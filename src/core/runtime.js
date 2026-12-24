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
  fetchImpl = fetch,
  isDesktopApp = false,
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
  let notifyTimer = null
  let syncQueue = Promise.resolve()

  function persistLiveStatus() {
    if (disposed) return
    void getSnapshot().then(snap => {
      if (disposed) return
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

  function flushNotify() {
    notifyTimer = null
    if (disposed) return
    persistLiveStatus()
    for (const fn of listeners) {
      try { fn() } catch {}
    }
  }

  function notify() {
    if (disposed || notifyTimer) return
    notifyTimer = setTimeout(flushNotify, 40)
    notifyTimer.unref?.()
  }

  const tunnel = createTunnelManager({ dataDir, fetchImpl, onUpdate: notify })

  function syncServer({ forceTunnelRestart = false } = {}) {
    syncQueue = syncQueue.then(async () => {
      if (disposed) return
      const settings = store.getSettings()
      externalHub.sync(settings.enabled ? settings.externalMcps : [])

      // Keep HTTP listener alive even when settings.enabled is false so Web /__admin never locks out headless users!
      const needsRestart = !serverHandle
        || serverHandle.port !== settings.port
        || serverHandle.bindHost !== settings.bindHost

      if (needsRestart) {
        if (serverHandle) {
          const prev = serverHandle
          serverHandle = null
          await prev.close().catch(() => {})
        }
        if (disposed) return
        try {
          const created = await listen({
            store,
            jobs,
            win32,
            externalHub,
            port: settings.port,
            bindHost: settings.bindHost,
            getDynamicOrigin: () => tunnel.getDynamicUrl(),
            onAdminAction: payload => handleAction(payload),
          })
          if (disposed) {
            await created.close().catch(() => {})
            return
          }
          serverHandle = created
          serverError = ''
        } catch (error) {
          serverError = error instanceof Error ? error.message : String(error)
        }
      }

      if (serverHandle && settings.enabled) {
        await tunnel.sync({ ...settings, port: serverHandle.port }, { forceRestart: forceTunnelRestart })
      } else {
        await tunnel.stop()
      }
      notify()
    }).catch(() => {})

    return syncQueue
  }

  async function getSnapshot() {
    const settings = store.getSettings()
    const tun = tunnel.snapshot()
    const actualPort = serverHandle?.port || settings.port
    const localUrl = `http://127.0.0.1:${actualPort}${settings.endpointPath}`
    const running = Boolean(serverHandle && settings.enabled)

    let publicBase = ''
    if (running) {
      if (['quick', 'ngrok', 'tailscale'].includes(settings.tunnelMode)) {
        publicBase = tun.status === 'running' ? tun.dynamicUrl : ''
      } else if (settings.tunnelMode === 'named') {
        publicBase = tun.status === 'running' ? (settings.publicUrl || '') : ''
      } else if (settings.tunnelMode === 'none') {
        publicBase = settings.customPublicUrl || settings.publicUrl || ''
      }
    }

    const publicMcpUrl = publicBase ? `${publicBase}${settings.endpointPath}` : ''
    const keySuffix = settings.allowQueryKey ? `?key=${encodeURIComponent(settings.accessKey)}` : ''
    const localKeyUrl = `${localUrl}${keySuffix}`
    const directKeyUrl = publicMcpUrl ? `${publicMcpUrl}${keySuffix}` : ''
    const connectUrl = directKeyUrl || localKeyUrl

    const localClients = await inspectLocalClients()
    const tools = await listAllTools({ externalHub }).catch(() => CORE_TOOL_DEFINITIONS)

    return {
      running,
      listening: Boolean(serverHandle),
      serverError,
      actualPort,
      localUrl,
      localKeyUrl,
      publicMcpUrl,
      directKeyUrl,
      connectUrl,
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

      // Auto-install required tunnel binary when user activates Quick / Named / Ngrok from GUI
      const requestedMode = payload.settings?.tunnelMode
      if (next.enabled && payload.autoInstall !== false) {
        if ((requestedMode === 'quick' || requestedMode === 'named') && !tunnel.snapshot().binaryInstalled) {
          try {
            await tunnel.installCloudflared()
          } catch (dlErr) {
            // In 'quick' mode, fall through so built-in Port-443 OpenSSH Quick Tunnel can still rescue!
            if (requestedMode !== 'quick') throw dlErr
          }
        } else if (requestedMode === 'ngrok' && !tunnel.snapshot().ngrokInstalled) {
          await tunnel.installNgrok()
        }
      }

      const portChanged = next.port !== prev.port || next.bindHost !== prev.bindHost
      if (payload.deferRestart && portChanged) {
        setTimeout(() => {
          void syncServer({ forceTunnelRestart: Boolean(payload.forceTunnelRestart) })
        }, 80)
        return getSnapshot()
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
      await tunnel.installCloudflared()
      await syncServer()
      return getSnapshot()
    }

    if (action === 'ngrok_install') {
      await tunnel.installNgrok()
      await syncServer()
      return getSnapshot()
    }

    if (action === 'tunnel_login') {
      if (!tunnel.snapshot().binaryInstalled) {
        await tunnel.installCloudflared()
      }
      const loginInfo = await tunnel.startCloudflareLogin({
        force: Boolean(payload.force),
        suppressAutoBrowser: isDesktopApp,
      })
      return { ...(await getSnapshot()), loginInfo }
    }

    if (action === 'tunnel_setup_named') {
      if (!tunnel.snapshot().binaryInstalled) {
        await tunnel.installCloudflared()
      }
      const created = await tunnel.setupNamedTunnel({
        tunnelName: payload.tunnelName,
        hostname: payload.hostname,
      })
      await store.updateSettings({
        tunnelMode: 'named',
        tunnelName: created.tunnelRef,
        tunnelToken: created.tunnelToken || '',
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
    await tunnel.refreshEnvironmentAsync({ force: true }).catch(() => {})
    if (autoStartController) {
      const actualAuto = await autoStartController.getAutoStart().catch(() => null)
      if (typeof actualAuto === 'boolean') {
        if (actualAuto !== store.getSettings().autoStart) {
          await store.updateSettings({ autoStart: actualAuto })
        }
        // Self-heal auto-start registry path in case the single-file portable EXE was moved or upgraded!
        if (actualAuto) {
          await autoStartController.setAutoStart(true).catch(() => {})
        }
      }
    }
    await syncServer()
    return getSnapshot()
  }

  async function dispose() {
    if (disposed) return
    disposed = true
    if (notifyTimer) {
      clearTimeout(notifyTimer)
      notifyTimer = null
    }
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
