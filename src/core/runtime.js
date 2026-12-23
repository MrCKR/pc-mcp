import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createExternalMcpHub } from './external-mcp.js'
import { createJobManager } from './jobs.js'
import {
  buildGenericMcpJsonSnippet,
  injectLocalClient,
  inspectLocalClients,
  removeLocalClient,
  syncPersistentStdioRuntime,
} from './local-clients.js'
import { listenPcMcpServer } from './server.js'
import { defaultDataDir, openPcMcpStore } from './store.js'
import { CORE_TOOL_DEFINITIONS, listAllTools } from './tools.js'
import { createTunnelManager } from './tunnel.js'
import { createWin32Bridge } from './win32.js'

export function createPcMcpRuntime({
  dataDir = defaultDataDir(),
  listen = listenPcMcpServer,
  onStateChange,
  autoStartController,
} = {}) {
  const store = openPcMcpStore(dataDir)
  const jobs = createJobManager()
  const win32 = createWin32Bridge()
  const externalHub = createExternalMcpHub()
  const listeners = new Set()
  if (onStateChange) listeners.add(onStateChange)

  let serverHandle = null
  let serverError = ''
  let disposed = false

  function persistLiveStatus() {
    void getSnapshot().then(snap => {
      const statusFile = join(dataDir, 'live-status.json')
      return writeFile(statusFile, JSON.stringify({
        pid: process.pid,
        updatedAt: Date.now(),
        running: snap.running,
        instanceName: snap.settings.instanceName,
        localUrl: snap.localUrl,
        adminUrl: `http://127.0.0.1:${snap.actualPort}/__admin`,
        publicMcpUrl: snap.publicMcpUrl,
        directKeyUrl: snap.directKeyUrl,
        tunnelMode: snap.settings.tunnelMode,
        tunnelStatus: snap.tunnel.status,
        tunnelError: snap.tunnel.error,
        toolCount: snap.toolCount,
      }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 }).catch(() => {})
    }).catch(() => {})
  }

  function notify() {
    persistLiveStatus()
    for (const fn of listeners) {
      try { fn() } catch {}
    }
  }

  const tunnel = createTunnelManager({ dataDir, onUpdate: notify })

  async function syncServer({ forceTunnelRestart = false } = {}) {
    if (disposed) return
    const settings = store.getSettings()
    externalHub.sync(settings.externalMcps)

    if (!settings.enabled) {
      if (serverHandle) {
        const prev = serverHandle
        serverHandle = null
        await prev.close().catch(() => {})
      }
      serverError = ''
      tunnel.stop()
      notify()
      return
    }

    const needsRestart = !serverHandle
      || serverHandle.port !== settings.port
      || serverHandle.bindHost !== settings.bindHost

    if (needsRestart) {
      if (serverHandle) {
        const prev = serverHandle
        serverHandle = null
        await prev.close().catch(() => {})
      }
      try {
        serverHandle = await listen({
          store,
          jobs,
          win32,
          externalHub,
          port: settings.port,
          bindHost: settings.bindHost,
          getDynamicOrigin: () => tunnel.snapshot().dynamicUrl,
          onAdminAction: payload => handleAction(payload),
        })
        serverError = ''
      } catch (error) {
        serverError = error instanceof Error ? error.message : String(error)
      }
    }

    if (serverHandle) {
      tunnel.sync({ ...settings, port: serverHandle.port }, { forceRestart: forceTunnelRestart })
    } else {
      tunnel.stop()
    }
    notify()
  }

  async function getSnapshot() {
    const settings = store.getSettings()
    const tun = tunnel.snapshot()
    const actualPort = serverHandle?.port || settings.port
    const localUrl = `http://127.0.0.1:${actualPort}${settings.endpointPath}`

    let publicBase = ''
    if (['quick', 'ngrok', 'tailscale'].includes(settings.tunnelMode)) {
      publicBase = tun.dynamicUrl || (settings.tunnelMode === 'ngrok' && settings.ngrokDomain ? `https://${settings.ngrokDomain}` : '')
    } else {
      publicBase = settings.publicUrl || ''
    }

    const publicMcpUrl = publicBase ? `${publicBase}${settings.endpointPath}` : ''
    const directKeyUrl = publicMcpUrl && settings.allowQueryKey
      ? `${publicMcpUrl}?key=${encodeURIComponent(settings.accessKey)}`
      : ''

    const localClients = await inspectLocalClients()
    const tools = await listAllTools({ externalHub }).catch(() => CORE_TOOL_DEFINITIONS)

    return {
      running: Boolean(serverHandle),
      serverError,
      actualPort,
      localUrl,
      publicMcpUrl,
      directKeyUrl,
      settings,
      tunnel: tun,
      tokens: store.listActiveTokens(),
      auditLog: store.getAuditLog().slice(0, 20),
      localClients,
      genericJsonSnippet: buildGenericMcpJsonSnippet({ dataDir }),
      toolCount: tools.length,
      toolNames: tools.map(t => t.name),
    }
  }

  async function handleAction(payload = {}) {
    const action = String(payload.action || '')

    if (action === 'status') {
      return getSnapshot()
    }

    if (action === 'save_settings') {
      const prev = store.getSettings()
      const next = await store.updateSettings(payload.settings || {})
      if (autoStartController && next.autoStart !== prev.autoStart) {
        await autoStartController.setAutoStart(next.autoStart)
      }
      await syncServer({ forceTunnelRestart: Boolean(payload.forceTunnelRestart) })
      return getSnapshot()
    }

    if (action === 'tunnel_reconnect') {
      await syncServer({ forceTunnelRestart: true })
      return getSnapshot()
    }

    if (action === 'toggle_enabled') {
      const cur = store.getSettings()
      await store.updateSettings({ enabled: payload.enabled !== undefined ? Boolean(payload.enabled) : !cur.enabled })
      await syncServer()
      return getSnapshot()
    }

    if (action === 'regenerate_key') {
      await store.regenerateAccessKey()
      notify()
      return getSnapshot()
    }

    if (action === 'revoke_token') {
      await store.revokeToken(String(payload.tokenId || ''))
      notify()
      return getSnapshot()
    }

    if (action === 'revoke_all_tokens') {
      await store.revokeAllTokens()
      notify()
      return getSnapshot()
    }

    if (action === 'tunnel_install') {
      const installed = await tunnel.installCloudflared()
      if (installed?.path && installed.path !== 'cloudflared') {
        await store.updateSettings({ tunnelBin: installed.path })
      }
      await syncServer()
      return getSnapshot()
    }

    if (action === 'ngrok_install') {
      await tunnel.installNgrok()
      await syncServer()
      return getSnapshot()
    }

    if (action === 'tunnel_login') {
      const loginInfo = await tunnel.startCloudflareLogin()
      return { ...(await getSnapshot()), loginInfo }
    }

    if (action === 'tunnel_setup_named') {
      const created = await tunnel.setupNamedTunnel({
        tunnelName: payload.tunnelName,
        hostname: payload.hostname,
      })
      await store.updateSettings({
        tunnelMode: 'named',
        tunnelName: created.tunnelRef,
        publicUrl: created.publicUrl,
        ...(payload.endpointPath ? { endpointPath: payload.endpointPath } : {}),
      })
      await syncServer({ forceTunnelRestart: true })
      return { ...(await getSnapshot()), createdTunnel: created }
    }

    if (action === 'inject_client') {
      await injectLocalClient(String(payload.clientId || ''), { dataDir })
      notify()
      return getSnapshot()
    }

    if (action === 'remove_client') {
      await removeLocalClient(String(payload.clientId || ''))
      notify()
      return getSnapshot()
    }

    throw new Error(`Unknown action: ${action}`)
  }

  async function start() {
    try { syncPersistentStdioRuntime(dataDir) } catch {}
    if (autoStartController) {
      const actualAuto = await autoStartController.getAutoStart().catch(() => null)
      if (typeof actualAuto === 'boolean' && actualAuto !== store.getSettings().autoStart) {
        await store.updateSettings({ autoStart: actualAuto })
      }
    }
    await syncServer()
    return getSnapshot()
  }

  async function dispose() {
    disposed = true
    tunnel.dispose()
    externalHub.dispose()
    win32.dispose()
    jobs.dispose()
    if (serverHandle) {
      const prev = serverHandle
      serverHandle = null
      await prev.close().catch(() => {})
    }
    await store.flush()
    listeners.clear()
  }

  return {
    store,
    jobs,
    win32,
    externalHub,
    tunnel,
    start,
    syncServer,
    getSnapshot,
    handleAction,
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    dispose,
  }
}
