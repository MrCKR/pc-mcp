import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { PROTOCOL_VERSION } from './contract.js'
import { sanitizeToolInputSchema } from './schema.js'

function connectStdioMcp(spec) {
  let child = null
  let rl = null
  let seq = 0
  let tools = []
  let readyPromise = null
  const pending = new Map()

  function failAll(reason) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
    pending.clear()
  }

  function sendRaw(obj) {
    if (!child?.stdin?.writable) throw new Error(`External MCP "${spec.id}" is not running.`)
    child.stdin.write(JSON.stringify(obj) + '\n', 'utf8')
  }

  function rpc(method, params = {}, timeoutMs = 20000) {
    const id = ++seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`External MCP "${spec.id}" ${method} timed out`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      sendRaw({ jsonrpc: '2.0', id, method, params })
    })
  }

  async function start() {
    if (readyPromise) return readyPromise
    readyPromise = (async () => {
      child = spawn(spec.command, spec.args || [], {
        env: { ...process.env, ...(spec.env || {}) },
        windowsHide: true,
        shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(spec.command),
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      child.stdout.setEncoding('utf8')
      rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
      rl.on('line', line => {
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
      child.on('close', code => {
        child = null
        rl = null
        readyPromise = null
        failAll(`External MCP "${spec.id}" exited (${code ?? 'unknown'})`)
      })
      child.on('error', err => {
        child = null
        rl = null
        readyPromise = null
        failAll(`External MCP "${spec.id}" error: ${err.message}`)
      })

      await rpc('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'pc-mcp-hub', version: '1.0.0' },
      }, 15000)
      sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })
      const listed = await rpc('tools/list', {}, 15000)
      tools = Array.isArray(listed?.tools) ? listed.tools : []
      return tools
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

  function dispose() {
    readyPromise = null
    failAll('Disposed')
    if (rl) {
      try { rl.close() } catch {}
      rl = null
    }
    if (child) {
      try { child.stdin?.end() } catch {}
      try { child.kill() } catch {}
      child = null
    }
  }

  return { id: spec.id, spec, listTools, callTool, dispose }
}

export function createExternalMcpHub() {
  const clients = new Map()
  let activeSpecsKey = ''

  function sync(specs = []) {
    const enabled = specs.filter(s => s && s.enabled !== false && s.id && s.command)
    const nextKey = JSON.stringify(enabled)
    if (nextKey === activeSpecsKey) return
    activeSpecsKey = nextKey
    for (const client of clients.values()) client.dispose()
    clients.clear()
    for (const spec of enabled) {
      clients.set(spec.id, connectStdioMcp(spec))
    }
  }

  async function listTools() {
    const entries = []
    for (const client of clients.values()) {
      try {
        const list = await client.listTools()
        for (const item of list) {
          entries.push({ ...item, clientId: client.id })
        }
      } catch {
        // An unhealthy external MCP should not break built-in PC tools.
      }
    }
    return entries
  }

  async function tryCallTool(exposedName, args) {
    const entries = await listTools()
    const match = entries.find(e => e.exposedName === exposedName)
    if (!match) return null
    const client = clients.get(match.clientId)
    if (!client) return null
    return client.callTool(match.originalName, args)
  }

  function dispose() {
    activeSpecsKey = ''
    for (const client of clients.values()) client.dispose()
    clients.clear()
  }

  return { sync, listTools, tryCallTool, dispose }
}
