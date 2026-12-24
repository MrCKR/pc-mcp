import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { extname } from 'node:path'
import { createInterface } from 'node:readline'
import { PROTOCOL_VERSION } from './contract.js'
import { sanitizeToolInputSchema } from './schema.js'

function quoteCmdToken(token) {
  const str = String(token)
  if (!str) return '""'
  if (!/[\s"&|<>^()%!]/.test(str)) return str
  return `"${str.replace(/"/g, '""')}"`
}

function resolveWindowsSpawnSpec(command, args = []) {
  if (process.platform !== 'win32') {
    return { file: command, args, windowsVerbatimArguments: false }
  }
  let resolved = command
  if (!extname(command) && !existsSync(command)) {
    try {
      const probe = spawnSync('where.exe', [command], { windowsHide: true, encoding: 'utf8', timeout: 3000 })
      if (probe.status === 0 && probe.stdout) {
        const lines = probe.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
        resolved = lines.find(l => /\.(exe|cmd|bat)$/i.test(l)) || lines[0] || command
      }
    } catch {}
  }

  if (/\.(cmd|bat)$/i.test(resolved)) {
    const cmdLine = [quoteCmdToken(resolved), ...args.map(quoteCmdToken)].join(' ')
    return {
      file: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      windowsVerbatimArguments: true,
    }
  }
  return { file: resolved, args, windowsVerbatimArguments: false }
}

function killExternalProcessTree(proc) {
  if (!proc) return
  try { proc.stdin?.destroy() } catch {}
  try { proc.stdout?.destroy() } catch {}
  try { proc.stderr?.destroy() } catch {}
  if (process.platform === 'win32' && proc.pid) {
    const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    killer.on('error', () => {})
  } else {
    try { proc.kill('SIGKILL') } catch {}
  }
}

function connectStdioMcp(spec) {
  let child = null
  let rl = null
  let seq = 0
  let tools = []
  let readyPromise = null
  let stderrTail = ''
  const pending = new Map()

  function failAll(reason) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
    pending.clear()
  }

  function sendRaw(obj) {
    if (!child?.stdin?.writable || child.stdin.destroyed) {
      throw new Error(`External MCP "${spec.id}" is not running.`)
    }
    child.stdin.write(JSON.stringify(obj) + '\n', 'utf8')
  }

  function rpc(method, params = {}, timeoutMs = 25000) {
    const id = ++seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`External MCP "${spec.id}" ${method} timed out`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try {
        sendRaw({ jsonrpc: '2.0', id, method, params })
      } catch (err) {
        clearTimeout(timer)
        pending.delete(id)
        reject(err)
      }
    })
  }

  function dispose() {
    readyPromise = null
    failAll('Disposed')
    if (rl) {
      try { rl.close() } catch {}
      rl = null
    }
    if (child) {
      const current = child
      child = null
      killExternalProcessTree(current)
    }
  }

  async function start() {
    if (readyPromise) return readyPromise
    readyPromise = (async () => {
      try {
        stderrTail = ''
        const spawnSpec = resolveWindowsSpawnSpec(spec.command, spec.args || [])
        const proc = spawn(spawnSpec.file, spawnSpec.args, {
          env: { ...process.env, ...(spec.env || {}) },
          windowsHide: true,
          windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        child = proc
        proc.stdin?.on('error', () => {})
        proc.stdout?.setEncoding('utf8')
        proc.stderr?.setEncoding('utf8')
        // Always drain stderr so external MCP servers never deadlock on a full 64 KB stderr pipe!
        proc.stderr?.on('data', chunk => {
          stderrTail = (stderrTail + chunk).slice(-4096)
        })

        const reader = createInterface({ input: proc.stdout, crlfDelay: Infinity })
        rl = reader
        reader.on('line', line => {
          if (child !== proc) return
          const trimmed = line.trim()
          if (!trimmed.startsWith('{')) return
          let msg
          try { msg = JSON.parse(trimmed) } catch { return }
          if (msg.id !== undefined && pending.has(msg.id)) {
            const entry = pending.get(msg.id)
            pending.delete(msg.id)
            clearTimeout(entry.timer)
            if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
            else entry.resolve(msg.result)
          }
        })
        proc.on('close', code => {
          if (child !== proc) return
          child = null
          rl = null
          readyPromise = null
          const detail = stderrTail.trim() ? `: ${stderrTail.trim().slice(-240)}` : ''
          failAll(`External MCP "${spec.id}" exited (${code ?? 'unknown'})${detail}`)
        })
        proc.on('error', err => {
          if (child !== proc) return
          child = null
          rl = null
          readyPromise = null
          failAll(`External MCP "${spec.id}" error: ${err.message}`)
        })

        await rpc('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'pc-mcp-hub', version: '1.0.0' },
        }, 35000)
        sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
        const listed = await rpc('tools/list', {}, 25000)
        tools = Array.isArray(listed?.tools) ? listed.tools : []
        return tools
      } catch (err) {
        dispose()
        throw err
      }
    })()
    return readyPromise
  }

  async function listTools() {
    const raw = await start()
    return raw.map(t => {
      const exposedName = spec.prefix !== false ? `${spec.id}__${t.name}` : t.name
      return {
        exposedName,
        originalName: t.name,
        definition: {
          name: exposedName,
          description: `[External MCP: ${spec.id}] ${t.description || t.name}`,
          inputSchema: sanitizeToolInputSchema(t.inputSchema || { type: 'object', properties: {} }),
        },
      }
    })
  }

  async function callTool(originalName, args) {
    await start()
    return rpc('tools/call', { name: originalName, arguments: args || {} }, 55000)
  }

  return { id: spec.id, spec, specJson: JSON.stringify(spec), listTools, callTool, dispose }
}

export function createExternalMcpHub() {
  const clients = new Map()

  function sync(specs = []) {
    const enabled = specs.filter(s => s && s.enabled !== false && s.id && s.command)
    const wantedIds = new Set(enabled.map(s => s.id))

    // Dispose only removed or modified clients so active sibling MCP servers aren't interrupted!
    for (const [id, existing] of clients) {
      if (!wantedIds.has(id)) {
        existing.dispose()
        clients.delete(id)
      }
    }

    for (const spec of enabled) {
      const specJson = JSON.stringify(spec)
      const existing = clients.get(spec.id)
      if (existing && existing.specJson === specJson) continue
      if (existing) existing.dispose()
      clients.set(spec.id, connectStdioMcp(spec))
    }
  }

  async function listTools() {
    const list = [...clients.values()]
    const settled = await Promise.allSettled(list.map(async client => ({
      clientId: client.id,
      items: await client.listTools(),
    })))
    const entries = []
    for (const res of settled) {
      if (res.status === 'fulfilled') {
        for (const item of res.value.items) {
          entries.push({ ...item, clientId: res.value.clientId })
        }
      }
    }
    return entries
  }

  async function tryCallTool(exposedName, args) {
    // Fast direct route for prefixed `<clientId>__<originalName>` without waiting on unrelated servers!
    const sep = exposedName.indexOf('__')
    if (sep > 0) {
      const prefixId = exposedName.slice(0, sep)
      const directClient = clients.get(prefixId)
      if (directClient && directClient.spec.prefix !== false) {
        return directClient.callTool(exposedName.slice(sep + 2), args)
      }
    }

    const entries = await listTools()
    const match = entries.find(e => e.exposedName === exposedName)
    if (!match) return null
    const client = clients.get(match.clientId)
    if (!client) return null
    return client.callTool(match.originalName, args)
  }

  function dispose() {
    for (const client of clients.values()) client.dispose()
    clients.clear()
  }

  return { sync, listTools, tryCallTool, dispose }
}
