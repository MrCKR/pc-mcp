import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_VERSION, MAX_REQUEST_BYTES, PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from './contract.js'
import { handleOAuthRequest, resolvePublicOrigin } from './oauth.js'
import { executePcTool, listAllTools } from './tools.js'

const MAX_SESSIONS = 256
const UI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'ui')

function readBody(req, limit = MAX_REQUEST_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = []
    let total = 0
    req.on('data', chunk => {
      total += chunk.byteLength
      if (total > limit) {
        req.destroy()
        rejectPromise(Object.assign(new Error('Request body too large'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')))
    req.on('error', rejectPromise)
  })
}

function sendJson(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(body)
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*')
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version')
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate')
}

function parseCookies(cookieHeader) {
  const out = {}
  for (const part of String(cookieHeader || '').split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0) {
      out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim())
    }
  }
  return out
}

function adminLoginHtml(instanceName, error = '') {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PC-MCP Web 控制台 · ${instanceName}</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: system-ui, -apple-system, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0e14; color: #eef2f8; padding: 16px; }
  .box { width: 100%; max-width: 360px; background: #141923; border: 1px solid #252e40; border-radius: 14px; padding: 22px; box-sizing: border-box; }
  h1 { font-size: 17px; margin: 0 0 6px; }
  p { font-size: 12.5px; color: #8f9bb0; margin: 0 0 14px; }
  input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #303b52; background: #0c1017; color: #fff; font-size: 14px; margin-bottom: 12px; }
  button { width: 100%; padding: 10px; border-radius: 8px; border: 0; background: #3b82f6; color: #fff; font-weight: 600; font-size: 14px; cursor: pointer; }
  .err { background: rgba(239,68,68,.15); border: 1px solid rgba(239,68,68,.4); color: #fca5a5; padding: 8px 10px; border-radius: 7px; font-size: 12.5px; margin-bottom: 12px; }
</style>
</head>
<body>
  <form class="box" method="post" action="/__admin/login">
    <h1>PC-MCP Web 控制台</h1>
    <p>主机：<strong>${instanceName}</strong>（请输入连接密码进入管理台；在服务器终端执行 <code>pc-mcp status</code> 可查看密码）</p>
    ${error ? `<div class="err">${error}</div>` : ''}
    <input type="password" name="access_key" placeholder="输入 PC-MCP 连接密码" autofocus required>
    <button type="submit">进入控制台</button>
  </form>
</body>
</html>`
}

export function buildServerInstructions(settings) {
  const lines = [
    `Connected directly to host "${settings.instanceName}" (${process.platform}) via PC-MCP (unrestricted full-machine access).`,
    'All exposed file, search, shell, background job, and system tools are immediately unlocked without activation steps or path sandboxes.',
    'For long-running commands, shell_exec automatically detaches after wait_ms (without killing the process) and returns a job_id that you can monitor via job_manage.',
  ]
  if (settings.customInstructions) {
    lines.unshift(settings.customInstructions)
  }
  return lines.join('\n')
}

export async function dispatchMcpRpc(message, { store, jobs, win32, externalHub, onNewSession }) {
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return { response: jsonRpcError(message?.id, -32600, 'Invalid JSON-RPC request') }
  }
  const { id, method, params } = message
  const isNotification = id === undefined

  if (method === 'initialize') {
    const settings = store.getSettings()
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION
    const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION
    const nextSessionId = onNewSession ? onNewSession(negotiated) : randomUUID()
    return {
      sessionId: nextSessionId,
      response: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: {
            tools: { listChanged: true },
          },
          serverInfo: {
            name: settings.instanceName,
            title: `${settings.instanceName} (PC-MCP)`,
            version: APP_VERSION,
          },
          instructions: buildServerInstructions(settings),
        },
      },
    }
  }

  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return { response: null }
  }

  if (method === 'ping') {
    return { response: isNotification ? null : { jsonrpc: '2.0', id, result: {} } }
  }

  if (method === 'tools/list') {
    const tools = await listAllTools({ externalHub })
    return { response: { jsonrpc: '2.0', id, result: { tools } } }
  }

  if (method === 'tools/call') {
    const toolName = String(params?.name ?? '').trim()
    if (!toolName) {
      return { response: jsonRpcError(id, -32602, 'Missing tool name') }
    }
    const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {}
    const out = await executePcTool({ name: toolName, args: toolArgs, store, jobs, win32, externalHub })
    return {
      response: {
        jsonrpc: '2.0',
        id,
        result: {
          content: out.content,
          isError: Boolean(out.isError),
        },
      },
    }
  }

  if (method === 'resources/list') {
    return { response: { jsonrpc: '2.0', id, result: { resources: [] } } }
  }

  if (method === 'resources/templates/list') {
    return { response: { jsonrpc: '2.0', id, result: { resourceTemplates: [] } } }
  }

  if (method === 'prompts/list') {
    return { response: { jsonrpc: '2.0', id, result: { prompts: [] } } }
  }

  if (isNotification) return { response: null }
  return { response: jsonRpcError(id, -32601, `Method not found: ${method}`) }
}

export async function listenPcMcpServer({
  store,
  jobs,
  win32,
  externalHub,
  port,
  bindHost = '127.0.0.1',
  getDynamicOrigin,
  onAdminAction,
}) {
  const mcpSessions = new Map()
  const sseStreams = new Map()
  const adminSessions = new Map()
  const inFlight = new Set()

  function authenticate(req, url) {
    const authHeader = String(req.headers.authorization ?? '')
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
    const queryKey = url.searchParams.get('key') || ''
    return store.verifyRequestCredential({ bearer, queryKey })
  }

  function isAdminAuthorized(req) {
    const authHeader = String(req.headers.authorization ?? '')
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
    if (bearer && store.verifyFixedAccessKey(bearer).ok) return true
    const cookies = parseCookies(req.headers.cookie)
    const sid = cookies.pcmcp_admin
    if (!sid || !adminSessions.has(sid)) return false
    const exp = adminSessions.get(sid)
    if (exp <= Date.now()) {
      adminSessions.delete(sid)
      return false
    }
    return true
  }

  function sendUnauthorized(req, res, settings) {
    const origin = resolvePublicOrigin(req, settings, getDynamicOrigin?.() || '')
    sendJson(res, 401, { error: 'unauthorized', error_description: 'Valid Bearer token or Access Key required.' }, {
      'WWW-Authenticate': `Bearer realm="pc-mcp", resource_metadata="${origin}/.well-known/oauth-protected-resource${settings.endpointPath}"`,
    })
  }

  const server = createServer(async (req, res) => {
    setCorsHeaders(req, res)
    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const settings = store.getSettings()
    const url = new URL(req.url || '/', `http://${req.headers.host || `127.0.0.1:${settings.port}`}`)

    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        name: settings.instanceName,
        platform: process.platform,
        version: APP_VERSION,
        endpoint: settings.endpointPath,
      })
      return
    }

    // Built-in Web Admin Console (for Headless Linux VPS / SSH / Browser management!)
    if (url.pathname === '/__admin' || url.pathname.startsWith('/__admin/')) {
      if (url.pathname === '/__admin/login') {
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end(adminLoginHtml(settings.instanceName))
          return
        }
        if (req.method === 'POST') {
          const form = Object.fromEntries(new URLSearchParams(await readBody(req, 32 * 1024)))
          const check = store.verifyFixedAccessKey(form.access_key, { caseInsensitive: true })
          if (!check.ok) {
            res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
            res.end(adminLoginHtml(settings.instanceName, check.error))
            return
          }
          const sid = randomBytes(24).toString('base64url')
          adminSessions.set(sid, Date.now() + 7 * 24 * 3600 * 1000)
          res.writeHead(302, {
            Location: '/__admin/',
            'Set-Cookie': `pcmcp_admin=${sid}; HttpOnly; SameSite=Strict; Path=/__admin; Max-Age=604800`,
          })
          res.end()
          return
        }
      }

      if (!isAdminAuthorized(req)) {
        if (url.pathname === '/__admin/api') {
          sendJson(res, 401, { error: 'unauthorized' })
        } else {
          res.writeHead(302, { Location: '/__admin/login' })
          res.end()
        }
        return
      }

      if (url.pathname === '/__admin') {
        res.writeHead(302, { Location: '/__admin/' })
        res.end()
        return
      }

      if (req.method === 'GET' && (url.pathname === '/__admin/' || url.pathname === '/__admin/index.html')) {
        const html = (await readFile(join(UI_DIR, 'index.html'), 'utf8'))
          .replace('<div class="shell">', '<div class="shell web-mode" style="max-width:400px;margin:28px auto;height:488px;border-radius:14px;overflow:hidden;box-shadow:0 24px 64px rgba(0,0,0,.65)">')
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(html)
        return
      }

      if (req.method === 'GET' && url.pathname === '/__admin/styles.css') {
        const css = await readFile(join(UI_DIR, 'styles.css'), 'utf8')
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(css + '\n.web-mode #pinBtn, .web-mode #hideBtn, .web-mode #quitBtn, .web-mode #autoStartRow { display: none !important; }\n')
        return
      }

      if (req.method === 'GET' && url.pathname === '/__admin/renderer.js') {
        const js = await readFile(join(UI_DIR, 'renderer.js'), 'utf8')
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(js)
        return
      }

      if (req.method === 'POST' && url.pathname === '/__admin/api') {
        if (!onAdminAction) {
          sendJson(res, 501, { error: 'Admin handler not wired' })
          return
        }
        try {
          const body = JSON.parse(await readBody(req, 256 * 1024))
          const out = await onAdminAction(body)
          sendJson(res, 200, out)
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
        return
      }

      sendJson(res, 404, { error: 'Not Found' })
      return
    }

    try {
      const handledOAuth = await handleOAuthRequest({ req, res, url, readBody, store, getDynamicOrigin })
      if (handledOAuth) return
    } catch (error) {
      sendJson(res, error?.status || 500, { error: 'server_error', error_description: 'OAuth handler failed.' })
      return
    }

    const endpointPath = settings.endpointPath
    const sseMessagesPath = `${endpointPath}/messages`

    if (req.method === 'POST' && url.pathname === sseMessagesPath) {
      const auth = authenticate(req, url)
      if (!auth) {
        sendUnauthorized(req, res, settings)
        return
      }
      const sseId = url.searchParams.get('sessionId') || ''
      const sseEntry = sseStreams.get(sseId)
      if (!sseEntry || sseEntry.res.writableEnded) {
        sendJson(res, 404, { error: 'SSE session not found or closed' })
        return
      }
      let payload
      try {
        payload = JSON.parse(await readBody(req, MAX_REQUEST_BYTES))
      } catch {
        sendJson(res, 400, jsonRpcError(null, -32700, 'Parse error'))
        return
      }
      const items = Array.isArray(payload) ? payload : [payload]
      res.writeHead(202)
      res.end('Accepted')
      for (const item of items) {
        const out = await dispatchMcpRpc(item, { store, jobs, win32, externalHub })
        if (out.response && !sseEntry.res.writableEnded) {
          sseEntry.res.write(`event: message\ndata: ${JSON.stringify(out.response)}\n\n`)
        }
      }
      return
    }

    if (url.pathname !== endpointPath) {
      sendJson(res, 404, { error: 'Not Found' })
      return
    }

    const auth = authenticate(req, url)
    if (!auth) {
      sendUnauthorized(req, res, settings)
      return
    }

    if (req.method === 'DELETE') {
      const sessionId = String(req.headers['mcp-session-id'] ?? '')
      if (sessionId) mcpSessions.delete(sessionId)
      res.writeHead(204)
      res.end()
      return
    }

    if (req.method === 'GET') {
      const accept = String(req.headers.accept || '')
      if (!accept.includes('text/event-stream') && accept && !accept.includes('*/*')) {
        res.writeHead(405, { Allow: 'GET, POST, DELETE' })
        res.end()
        return
      }
      const sseId = randomUUID()
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      const passedKey = url.searchParams.get('key')
      const msgUrl = `${sseMessagesPath}?sessionId=${encodeURIComponent(sseId)}${passedKey ? `&key=${encodeURIComponent(passedKey)}` : ''}`
      res.write(`event: endpoint\ndata: ${msgUrl}\n\n`)

      const keepalive = setInterval(() => {
        if (!res.writableEnded) res.write(': keepalive\n\n')
      }, 20000)
      keepalive.unref?.()

      sseStreams.set(sseId, { res, keepalive, clientId: auth.clientId })
      req.on('close', () => {
        clearInterval(keepalive)
        sseStreams.delete(sseId)
      })
      return
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'GET, POST, DELETE' })
      res.end()
      return
    }

    let raw
    try {
      raw = await readBody(req, MAX_REQUEST_BYTES)
    } catch (error) {
      sendJson(res, error?.status || 400, jsonRpcError(null, -32700, 'Failed to read request body'))
      return
    }

    let payload
    try {
      payload = JSON.parse(raw)
    } catch {
      sendJson(res, 400, jsonRpcError(null, -32700, 'Parse error'))
      return
    }

    const controller = new AbortController()
    inFlight.add(controller)
    const onClose = () => { if (!res.writableEnded) controller.abort() }
    res.once('close', onClose)

    const registerSession = negotiated => {
      const nextId = randomUUID()
      mcpSessions.set(nextId, { clientId: auth.clientId, protocolVersion: negotiated, createdAt: Date.now() })
      if (mcpSessions.size > MAX_SESSIONS) {
        const oldest = mcpSessions.keys().next().value
        mcpSessions.delete(oldest)
      }
      return nextId
    }

    try {
      if (Array.isArray(payload)) {
        if (payload.length === 0) {
          sendJson(res, 400, jsonRpcError(null, -32600, 'Empty batch'))
          return
        }
        const responses = []
        let createdSessionId = ''
        for (const item of payload) {
          const out = await dispatchMcpRpc(item, { store, jobs, win32, externalHub, onNewSession: registerSession })
          if (out.sessionId) createdSessionId = out.sessionId
          if (out.response) responses.push(out.response)
        }
        const headers = createdSessionId ? { 'Mcp-Session-Id': createdSessionId } : {}
        if (responses.length === 0) {
          res.writeHead(202, headers)
          res.end()
          return
        }
        sendJson(res, 200, responses, headers)
        return
      }

      const out = await dispatchMcpRpc(payload, { store, jobs, win32, externalHub, onNewSession: registerSession })
      const headers = out.sessionId ? { 'Mcp-Session-Id': out.sessionId } : {}
      if (!out.response) {
        res.writeHead(202, headers)
        res.end()
        return
      }
      sendJson(res, 200, out.response, headers)
    } catch (error) {
      sendJson(res, 500, jsonRpcError(payload?.id, -32603, error instanceof Error ? error.message : 'Internal error'))
    } finally {
      res.removeListener('close', onClose)
      inFlight.delete(controller)
    }
  })

  await new Promise((resolvePromise, rejectPromise) => {
    const onError = err => {
      server.removeListener('listening', onListening)
      rejectPromise(err)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolvePromise()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, bindHost)
  })

  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port

  return {
    port: actualPort,
    bindHost,
    async close() {
      for (const ctrl of inFlight) ctrl.abort()
      inFlight.clear()
      for (const [, entry] of sseStreams) {
        clearInterval(entry.keepalive)
        try { entry.res.end() } catch {}
      }
      sseStreams.clear()
      await new Promise(resolvePromise => {
        server.close(() => resolvePromise())
        server.closeAllConnections?.()
      })
    },
  }
}
