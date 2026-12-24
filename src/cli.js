#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createExternalMcpHub } from './core/external-mcp.js'
import { createJobManager } from './core/jobs.js'
import {
  getLinuxServiceLogs,
  getLinuxServiceStatus,
  installLinuxService,
  restartLinuxService,
  uninstallLinuxService,
} from './core/linux-service.js'
import { createPcMcpRuntime } from './core/runtime.js'
import { dispatchMcpRpc } from './core/server.js'
import { defaultDataDir, openPcMcpStore } from './core/store.js'
import { certPemPath, createTunnelManager } from './core/tunnel.js'
import { createWin32Bridge } from './core/win32.js'

const VALUE_FLAGS = new Set(['name', 'key', 'port', 'path', 'bind', 'tunnel', 'token', 'domain', 'public-url'])
const args = process.argv.slice(2)
const mode = (args[0] || 'help').toLowerCase()

function parseFlags(argv) {
  const flags = {}
  const positional = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') {
      positional.push(...argv.slice(i + 1))
      break
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq > 2) {
        flags[token.slice(2, eq)] = token.slice(eq + 1)
      } else {
        const key = token.slice(2)
        const next = argv[i + 1]
        if (VALUE_FLAGS.has(key)) {
          if (next === undefined || next.startsWith('--')) {
            throw new Error(`选项 --${key} 需要提供参数值。`)
          }
          flags[key] = next
          i++
        } else if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      }
    } else {
      positional.push(token)
    }
  }
  return { flags, positional }
}

function readLiveStatus(dataDir) {
  const file = join(dataDir, 'live-status.json')
  if (!existsSync(file)) return null
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (data?.pid) {
      let processAlive = false
      try {
        process.kill(Number(data.pid), 0)
        processAlive = true
      } catch (err) {
        processAlive = err?.code === 'EPERM'
      }
      return { ...data, alive: processAlive && data.running !== false }
    }
    return data
  } catch {
    return null
  }
}

function printStatusBanner({ settings, live, svc }) {
  const statusTag = !settings.enabled ? 'PAUSED' : (live?.alive ? 'RUNNING' : 'CONFIGURED')
  console.log('============================================================')
  console.log(`  PC-MCP (${process.platform}) · ${statusTag}`)
  console.log('------------------------------------------------------------')
  console.log(`  Instance Name : ${settings.instanceName}`)
  console.log(`  Access Key    : ${settings.accessKey}`)
  console.log(`  Tunnel Mode   : ${settings.tunnelMode}${live?.tunnelStatus ? ` (${live.tunnelStatus})` : ''}`)
  console.log(`  Local MCP URL : http://127.0.0.1:${settings.port}${settings.endpointPath}`)
  console.log(`  Web Console   : http://127.0.0.1:${settings.port}/__admin`)
  const fallbackStaticUrl = settings.tunnelMode === 'none'
    ? (settings.customPublicUrl || settings.publicUrl)
    : (settings.tunnelMode === 'named' ? settings.publicUrl : '')
  const pubUrl = live?.alive && live?.publicMcpUrl
    ? live.publicMcpUrl
    : (fallbackStaticUrl ? `${fallbackStaticUrl}${settings.endpointPath}` : '')
  if (pubUrl) {
    console.log(`  Public MCP URL: ${pubUrl}`)
    if (settings.allowQueryKey) {
      console.log(`  Direct Key URL: ${pubUrl}?key=${encodeURIComponent(settings.accessKey)}`)
    }
  } else if (settings.tunnelMode !== 'none') {
    console.log('  Public MCP URL: (Start service to allocate live tunnel URL)')
  }
  if (svc?.supported) {
    console.log(`  systemd       : ${svc.installed ? svc.state : 'not installed'} (${svc.mode})`)
  }
  if (live?.tunnelError) {
    console.log(`  Tunnel Notice : ${live.tunnelError}`)
  }
  console.log('============================================================')
}

async function restartRunningDaemonIfNeeded() {
  if (process.platform === 'linux') {
    const svc = getLinuxServiceStatus()
    if (svc.installed && svc.active) {
      restartLinuxService()
      await new Promise(r => setTimeout(r, 4000))
      return true
    }
  }
  return false
}

if (mode === 'stdio') {
  const writeStderr = (...items) => process.stderr.write(items.map(String).join(' ') + '\n')
  console.log = writeStderr
  console.info = writeStderr
  console.debug = writeStderr
  console.warn = writeStderr

  const store = openPcMcpStore()
  const jobs = createJobManager()
  const win32 = createWin32Bridge()
  const externalHub = createExternalMcpHub()
  externalHub.sync(store.getSettings().externalMcps)

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let inFlightCount = 0
  let stdinClosed = false
  let shuttingDown = false

  const maybeFinalizeShutdown = async () => {
    if (shuttingDown || !stdinClosed || inFlightCount > 0) return
    shuttingDown = true
    externalHub.dispose()
    win32.dispose()
    jobs.dispose()
    await store.flush().catch(() => {})
    await new Promise(r => process.stdout.write('', () => r()))
    process.exit(0)
  }

  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    let payload
    try {
      payload = JSON.parse(trimmed)
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n')
      return
    }

    inFlightCount += 1
    void (async () => {
      try {
        if (Array.isArray(payload)) {
          if (payload.length === 0) {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Empty batch' } }) + '\n')
            return
          }
          const responses = []
          for (const item of payload) {
            try {
              const out = await dispatchMcpRpc(item, { store, jobs, win32, externalHub, clientName: 'stdio' })
              if (out.response) responses.push(out.response)
            } catch (err) {
              responses.push({ jsonrpc: '2.0', id: item?.id ?? null, error: { code: -32603, message: err instanceof Error ? err.message : String(err) } })
            }
          }
          if (responses.length > 0) {
            process.stdout.write(JSON.stringify(responses) + '\n')
          }
          return
        }

        const out = await dispatchMcpRpc(payload, { store, jobs, win32, externalHub, clientName: 'stdio' })
        if (out.response) {
          process.stdout.write(JSON.stringify(out.response) + '\n')
        }
      } catch (err) {
        if (payload?.id !== undefined) {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: payload.id,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          }) + '\n')
        }
      } finally {
        inFlightCount -= 1
        void maybeFinalizeShutdown()
      }
    })()
  })

  rl.on('close', () => {
    stdinClosed = true
    void maybeFinalizeShutdown()
  })
  process.on('SIGINT', () => { stdinClosed = true; inFlightCount = 0; void maybeFinalizeShutdown() })
  process.on('SIGTERM', () => { stdinClosed = true; inFlightCount = 0; void maybeFinalizeShutdown() })
} else if (mode === 'serve') {
  const { flags } = parseFlags(args.slice(1))
  const runtime = createPcMcpRuntime()
  const patch = { enabled: true }
  if (typeof flags.port === 'string') patch.port = Number(flags.port)
  if (typeof flags.name === 'string') patch.instanceName = flags.name
  if (typeof flags.key === 'string') patch.accessKey = flags.key
  if (typeof flags.path === 'string') patch.endpointPath = flags.path
  if (typeof flags.bind === 'string') patch.bindHost = flags.bind
  if (typeof flags.tunnel === 'string') patch.tunnelMode = flags.tunnel

  await runtime.store.updateSettings(patch)

  const cur = runtime.store.getSettings()
  if ((cur.tunnelMode === 'quick' || cur.tunnelMode === 'named') && !runtime.tunnel.snapshot().binaryInstalled) {
    console.log('[PC-MCP] Auto-downloading cloudflared binary for Linux/PC...')
    try {
      await runtime.tunnel.installCloudflared()
    } catch (err) {
      console.error(`[PC-MCP] Warning: cloudflared auto-install failed: ${err.message}`)
    }
  }
  if (cur.tunnelMode === 'ngrok' && !runtime.tunnel.snapshot().ngrokInstalled) {
    console.log('[PC-MCP] Auto-downloading ngrok binary...')
    try {
      await runtime.tunnel.installNgrok()
    } catch (err) {
      console.error(`[PC-MCP] Warning: ngrok auto-install failed: ${err.message}`)
    }
  }

  let snap = await runtime.start()
  if (!snap.listening) {
    console.error(`[PC-MCP] Failed to bind local server: ${snap.serverError || 'Unknown error'}`)
    await runtime.dispose()
    process.exit(1)
  }

  if (['quick', 'ngrok', 'tailscale'].includes(snap.settings.tunnelMode)) {
    const deadline = Date.now() + 12000
    while (!snap.publicMcpUrl && snap.tunnel.status === 'starting' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 400))
      snap = await runtime.getSnapshot()
    }
  }

  const finalSnap = await runtime.getSnapshot()
  printStatusBanner({
    settings: finalSnap.settings,
    live: {
      alive: finalSnap.running,
      publicMcpUrl: finalSnap.publicMcpUrl,
      tunnelStatus: finalSnap.tunnel.status,
      tunnelError: finalSnap.tunnel.error,
    },
    svc: getLinuxServiceStatus(),
  })

  const stop = async () => {
    await runtime.dispose()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  process.on('SIGHUP', stop)
} else if (mode === 'status') {
  const dataDir = defaultDataDir()
  const store = openPcMcpStore(dataDir)
  printStatusBanner({
    settings: store.getSettings(),
    live: readLiveStatus(dataDir),
    svc: getLinuxServiceStatus(),
  })
} else if (mode === 'set') {
  const { flags } = parseFlags(args.slice(1))
  const dataDir = defaultDataDir()
  const store = openPcMcpStore(dataDir)
  if (flags['random-key']) {
    await store.regenerateAccessKey()
  }
  const patch = {}
  if (flags.enable) patch.enabled = true
  if (flags.disable) patch.enabled = false
  if (typeof flags.name === 'string') patch.instanceName = flags.name
  if (typeof flags.key === 'string') patch.accessKey = flags.key
  if (typeof flags.port === 'string') patch.port = Number(flags.port)
  if (typeof flags.path === 'string') patch.endpointPath = flags.path
  if (typeof flags.bind === 'string') patch.bindHost = flags.bind
  if (typeof flags['public-url'] === 'string') patch.customPublicUrl = flags['public-url']
  if (flags['no-query-key']) patch.allowQueryKey = false
  if (flags['allow-query-key']) patch.allowQueryKey = true

  if (Object.keys(patch).length > 0) {
    await store.updateSettings(patch)
  }
  const restarted = await restartRunningDaemonIfNeeded()
  if (restarted) console.log('[PC-MCP] Applied settings and restarted background service.')
  printStatusBanner({
    settings: store.getSettings(),
    live: readLiveStatus(dataDir),
    svc: getLinuxServiceStatus(),
  })
} else if (mode === 'tunnel') {
  const sub = (args[1] || '').toLowerCase()
  const { flags } = parseFlags(args.slice(2))
  const dataDir = defaultDataDir()
  const store = openPcMcpStore(dataDir)
  const tm = createTunnelManager({ dataDir })

  try {
    await tm.refreshEnvironmentAsync({ force: true })
    if (sub === 'quick') {
      if (!tm.snapshot().binaryInstalled) {
        console.log('[PC-MCP] Installing cloudflared...')
        await tm.installCloudflared()
      }
      await store.updateSettings({ tunnelMode: 'quick' })
      await restartRunningDaemonIfNeeded()
      console.log('Switched tunnel mode to Cloudflare Quick Tunnel.')
    } else if (sub === 'named') {
      const hostname = args[2] || flags.host || ''
      if (!hostname) {
        console.error('Usage: pc-mcp tunnel named <sub.yourdomain.com>')
        tm.dispose()
        process.exit(1)
      }
      if (!tm.snapshot().binaryInstalled) {
        console.log('Installing cloudflared...')
        await tm.installCloudflared()
      }
      if (!existsSync(certPemPath()) || flags.force) {
        console.log('Starting Cloudflare login... Open the URL below in any browser to authorize your domain:')
        const info = await tm.startCloudflareLogin({ force: Boolean(flags.force) })
        if (info.loginUrl) console.log(`\n  ${info.loginUrl}\n`)
        console.log('Waiting for authorization to complete...')
        const deadline = Date.now() + 180000
        while (!existsSync(certPemPath()) && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 1500))
        }
        if (!existsSync(certPemPath())) {
          console.error('Timed out waiting for Cloudflare login.')
          tm.dispose()
          process.exit(1)
        }
      }
      console.log(`Binding fixed tunnel for ${hostname}...`)
      const created = await tm.setupNamedTunnel({ tunnelName: typeof flags.name === 'string' ? flags.name : '', hostname })
      await store.updateSettings({
        tunnelMode: 'named',
        tunnelName: created.tunnelRef,
        tunnelToken: created.tunnelToken || '',
        publicUrl: created.publicUrl,
      })
      await restartRunningDaemonIfNeeded()
      console.log(`Fixed tunnel bound permanently: ${created.publicUrl}${store.getSettings().endpointPath}`)
    } else if (sub === 'ngrok') {
      if (!tm.snapshot().ngrokInstalled) {
        console.log('Downloading ngrok...')
        await tm.installNgrok()
      }
      const patch = { tunnelMode: 'ngrok' }
      if (typeof flags.token === 'string') patch.ngrokAuthToken = flags.token
      if (typeof flags.domain === 'string') patch.ngrokDomain = flags.domain
      await store.updateSettings(patch)
      await restartRunningDaemonIfNeeded()
      console.log('Configured ngrok tunnel.')
    } else if (sub === 'tailscale') {
      await store.updateSettings({ tunnelMode: 'tailscale' })
      await restartRunningDaemonIfNeeded()
      console.log('Configured Tailscale Funnel mode.')
    } else if (sub === 'none') {
      await store.updateSettings({
        tunnelMode: 'none',
        ...(typeof flags['public-url'] === 'string' ? { customPublicUrl: flags['public-url'] } : {}),
      })
      await restartRunningDaemonIfNeeded()
      console.log('Disabled built-in tunnel.')
    } else {
      console.error('Usage: pc-mcp tunnel <quick|named|ngrok|tailscale|none>')
      tm.dispose()
      process.exit(1)
    }
  } finally {
    tm.dispose()
  }

  printStatusBanner({
    settings: store.getSettings(),
    live: readLiveStatus(dataDir),
    svc: getLinuxServiceStatus(),
  })
} else if (mode === 'service') {
  const action = (args[1] || 'status').toLowerCase()
  if (action === 'install') {
    const res = await installLinuxService()
    console.log(`Installed and started systemd (${res.mode}) service: ${res.unitPath}`)
    await new Promise(r => setTimeout(r, 4500))
    const store = openPcMcpStore()
    printStatusBanner({
      settings: store.getSettings(),
      live: readLiveStatus(defaultDataDir()),
      svc: getLinuxServiceStatus(),
    })
  } else if (action === 'uninstall') {
    const res = await uninstallLinuxService()
    console.log(`Removed systemd service: ${res.unitPath}`)
  } else if (action === 'restart') {
    restartLinuxService()
    await new Promise(r => setTimeout(r, 4000))
    const store = openPcMcpStore()
    printStatusBanner({
      settings: store.getSettings(),
      live: readLiveStatus(defaultDataDir()),
      svc: getLinuxServiceStatus(),
    })
  } else if (action === 'logs') {
    console.log(getLinuxServiceLogs())
  } else {
    const st = getLinuxServiceStatus()
    console.log(st.output || JSON.stringify(st, null, 2))
  }
} else {
  console.log(`PC-MCP CLI (Windows / Headless Linux / macOS)

Commands:
  pc-mcp serve [--tunnel quick|named|ngrok|tailscale|none] [--port 17880] [--name "My-Linux"]
  pc-mcp status
  pc-mcp set [--enable|--disable] [--name "Server"] [--key "MySecret"] [--random-key] [--port 17880] [--path /mcp] [--bind 127.0.0.1]
  pc-mcp tunnel quick
  pc-mcp tunnel named <sub.yourdomain.com> [--force]
  pc-mcp tunnel ngrok --token <AUTHTOKEN> [--domain <xxx.ngrok-free.app>]
  pc-mcp tunnel tailscale
  pc-mcp tunnel none [--public-url https://...]
  pc-mcp service <install|uninstall|restart|status|logs>   (Linux systemd auto-start daemon)
  pc-mcp stdio                                             (Local stdio MCP transport)`)
}
