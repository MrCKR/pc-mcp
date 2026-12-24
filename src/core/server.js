import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_VERSION, MAX_REQUEST_BYTES, PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from './contract.js'
import { handleOAuthRequest, resolvePublicOrigin } from './oauth.js'
import { executePcTool, listAllTools } from './tools.js'

const MAX_SESSIONS = 256
const MAX_ADMIN_SESSIONS = 64
const RAW_UI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'ui')
const UNPACKED_UI_DIR = RAW_UI_DIR.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')
const UI_DIR = existsSync(RAW_UI_DIR) ? RAW_UI_DIR : UNPACKED_UI_DIR

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function readBody(req, limit = MAX_REQUEST_BYTES) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = []
    let total = 0
    let settled = false
    const done = (err, val) => {
      if (settled) return
      settled = true
      if (err) rejectPromise(err)
      else resolvePromise(val)
    }
    req.on('data', chunk => {
      if (settled) return
      total += chunk.byteLength
      if (total > limit) {
        req.resume()
        done(Object.assign(new Error('Request body too large'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')))
    req.on('error', err => done(err))
    req.on('aborted', () => done(Object.assign(new Error('Request aborted'), { status: 400 })))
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
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS')
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID, Cache-Control, ngrok-skip-browser-warning',
  )
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate')
}

function parseCookies(cookieHeader) {
  const out = {}
  for (const part of String(cookieHeader || '').split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0) {
      const key = part.slice(0, eq).trim()
      const rawVal = part.slice(eq + 1).trim()
      try {
        out[key] = decodeURIComponent(rawVal)
      } catch {
        out[key] = rawVal
      }
    }
  }
  return out
}

function extractClientIp(req) {
  const remote = String(req?.socket?.remoteAddress || '')
  const isLocalProxy = !remote || remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  if (isLocalProxy) {
    const cfIp = String(req?.headers?.['cf-connecting-ip'] || '').trim()
    if (cfIp) return cfIp
    const xff = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim()
    if (xff) return xff
  }
  return remote || 'local'
}

function extractBearerToken(req) {
  const authHeader = String(req.headers.authorization ?? '')
  const match = authHeader.match(/^Bearer\s+(.+)$/i)
  return match ? match[1].trim() : ''
}

function adminLoginHtml(instanceName, error = '') {
  const safeName = escapeHtml(instanceName)
  const safeError = escapeHtml(error)
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PC-MCP Web 控制台 · ${safeName}</title>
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
    <p>主机：<strong>${safeName}</strong>（请输入连接密码进入管理台；在服务器终端执行 <code>pc-mcp status</code> 可查看密码）</p>
    ${safeError ? `<div class="err">${safeError}</div>` : ''}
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

export async function dispatchMcpRpc(message, { store, jobs, win32, externalHub, clientName = '', onNewSession }) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return { response: jsonRpcError(message?.id, -32600, 'Invalid JSON-RPC request') }
  }
  const { id, method, params } = message
  const isNotification = id === undefined

  if (method === 'initialize') {
    const settings = store.getSettings()
    const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION
    const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION
    const nextSessionId = onNewSession ? onNewSession(negotiated) : randomUUID()
    if (isNotification) return { sessionId: nextSessionId, response: null }
    return {
      sessionId: nextSessionId,
      response: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: {
            tools: { listChanged: false },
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
    if (isNotification) return { response: null }
    const tools = await listAllTools({ externalHub })
    return { response: { jsonrpc: '2.0', id, result: { tools } } }
  }

  if (method === 'tools/call') {
    const toolName = String(params?.name ?? '').trim()
    if (!toolName) {
      return { response: isNotification ? null : jsonRpcError(id, -32602, 'Missing tool name') }
    }
    const toolArgs = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments
      : {}
    const out = await executePcTool({ name: toolName, args: toolArgs, store, jobs, win32, externalHub, clientName })
    if (isNotification) return { response: null }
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
    return { response: isNotification ? null : { jsonrpc: '2.0', id, result: { resources: [] } } }
  }

  if (method === 'resources/templates/list') {
    return { response: isNotification ? null : { jsonrpc: '2.0', id, result: { resourceTemplates: [] } } }
  }

  if (method === 'prompts/list') {
    return { response: isNotification ? null : { jsonrpc: '2.0', id, result: { prompts: [] } } }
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
  const deletedSessionIds = new Set()
  const sseStreams = new Map()
  const adminSessions = new Map()
  const inFlight = new Set()

  function authenticate(req, url) {
    const bearer = extractBearerToken(req)
    const queryKey = url.searchParams.get('key') || ''
    const clientIp = extractClientIp(req)
    return store.verifyRequestCredential({ bearer, queryKey, clientIp })
  }

  function pruneAdminSessions(now = Date.now()) {
    for (const [k, exp] of adminSessions) {
      if (exp <= now) adminSessions.delete(k)
    }
    while (adminSessions.size > MAX_ADMIN_SESSIONS) {
      const oldest = adminSessions.keys().next().value
      adminSessions.delete(oldest)
    }
  }

  function isAdminAuthorized(req) {
    const bearer = extractBearerToken(req)
    const clientIp = extractClientIp(req)
    if (bearer && store.verifyFixedAccessKey(bearer, { clientIp }).ok) return true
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
    const publicBase = resolvePublicOrigin(req, settings, getDynamicOrigin?.() || '')
    let origin = publicBase
    let basePath = ''
    try {
      const u = new URL(publicBase)
      origin = u.origin
      basePath = u.pathname.replace(/\/+$/, '')
    } catch {}
    sendJson(res, 401, { error: 'unauthorized', error_description: 'Valid Bearer token or Access Key required.' }, {
      'WWW-Authenticate': `Bearer realm="pc-mcp", resource_metadata="${origin}/.well-known/oauth-protected-resource${basePath}${settings.endpointPath}"`,
    })
  }

  const server = createServer(async (req, res) => {
    try {
      const settings = store.getSettings()
      let url
      try {
        const rawHost = String(req.headers.host || '').trim()
        const safeBase = rawHost && /^[a-zA-Z0-9._:\-[\]]+$/.test(rawHost)
          ? `http://${rawHost}`
          : `http://127.0.0.1:${settings.port}`
        url = new URL(req.url || '/', safeBase)
      } catch {
        sendJson(res, 400, { error: 'Bad Request' })
        return
      }

      const isAdminRoute = url.pathname === '/__admin' || url.pathname.startsWith('/__admin/')
      const isAuthorizePage = url.pathname === '/oauth/authorize'
      if (!isAdminRoute && !isAuthorizePage) {
        setCorsHeaders(req, res)
        if (req.method === 'OPTIONS') {
          res.writeHead(204)
          res.end()
          return
        }
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          enabled: settings.enabled,
          name: settings.instanceName,
          platform: process.platform,
          version: APP_VERSION,
          endpoint: settings.endpointPath,
        })
        return
      }

      // Built-in Web Admin Console (stays reachable even when settings.enabled is paused!)
      if (isAdminRoute) {
        const adminSecHeaders = {
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'",
        }

        if (url.pathname === '/__admin/logout') {
          const cookies = parseCookies(req.headers.cookie)
          if (cookies.pcmcp_admin) adminSessions.delete(cookies.pcmcp_admin)
          res.writeHead(302, {
            ...adminSecHeaders,
            'Set-Cookie': 'pcmcp_admin=; HttpOnly; Path=/__admin; Max-Age=0; SameSite=Strict',
            Location: '/__admin/login',
          })
          res.end()
          return
        }

        if (url.pathname === '/__admin/login') {
          if (req.method === 'GET') {
            res.writeHead(200, { ...adminSecHeaders, 'Content-Type': 'text/html; charset=utf-8' })
            res.end(adminLoginHtml(settings.instanceName))
            return
          }
          if (req.method === 'POST') {
            let form
            try {
              form = Object.fromEntries(new URLSearchParams(await readBody(req, 32 * 1024)))
            } catch {
              res.writeHead(400, { ...adminSecHeaders, 'Content-Type': 'text/html; charset=utf-8' })
              res.end(adminLoginHtml(settings.instanceName, '请求无效，请重试。'))
              return
            }
            const check = store.verifyFixedAccessKey(form.access_key, {
              caseInsensitive: true,
              clientIp: extractClientIp(req),
            })
            if (!check.ok) {
              res.writeHead(401, { ...adminSecHeaders, 'Content-Type': 'text/html; charset=utf-8' })
              res.end(adminLoginHtml(settings.instanceName, check.error))
              return
            }
            pruneAdminSessions()
            const sid = randomBytes(24).toString('base64url')
            adminSessions.set(sid, Date.now() + 7 * 24 * 3600 * 1000)
            const isHttps = String(req.headers['x-forwarded-proto'] || '').includes('https')
              || /"scheme"\s*:\s*"https"/i.test(String(req.headers['cf-visitor'] || ''))
            res.writeHead(302, {
              ...adminSecHeaders,
              'Set-Cookie': `pcmcp_admin=${sid}; HttpOnly; Path=/__admin; Max-Age=${7 * 24 * 3600}; SameSite=Strict${isHttps ? '; Secure' : ''}`,
              Location: '/__admin/',
            })
            res.end()
            return
          }
        }

        if (!isAdminAuthorized(req)) {
          if (url.pathname === '/__admin/api') {
            sendJson(res, 401, { error: 'Unauthorized' }, adminSecHeaders)
          } else {
            res.writeHead(302, { ...adminSecHeaders, Location: '/__admin/login' })
            res.end()
          }
          return
        }

        if (url.pathname === '/__admin') {
          res.writeHead(302, { ...adminSecHeaders, Location: '/__admin/' })
          res.end()
          return
        }

        if (req.method === 'GET' && (url.pathname === '/__admin/' || url.pathname === '/__admin/index.html')) {
          const html = (await readFile(join(UI_DIR, 'index.html'), 'utf8'))
            .replace('<div class="shell">', '<div class="shell web-mode" style="max-width:400px;margin:28px auto;height:488px;border-radius:14px;overflow:hidden;box-shadow:0 24px 64px rgba(0,0,0,.65)">')
          res.writeHead(200, { ...adminSecHeaders, 'Content-Type': 'text/html; charset=utf-8' })
          res.end(html)
          return
        }

        if (req.method === 'GET' && url.pathname === '/__admin/styles.css') {
          const css = await readFile(join(UI_DIR, 'styles.css'), 'utf8')
          res.writeHead(200, { ...adminSecHeaders, 'Content-Type': 'text/css; charset=utf-8' })
          res.end(css + '\n.web-mode #pinBtn, .web-mode #hideBtn, .web-mode #quitBtn, .web-mode #autoStartRow { display: none !important; }\n')
          return
        }

        if (req.method === 'GET' && url.pathname === '/__admin/renderer.js') {
          const js = await readFile(join(UI_DIR, 'renderer.js'), 'utf8')
          res.writeHead(200, { ...adminSecHeaders, 'Content-Type': 'text/javascript; charset=utf-8' })
          res.end(js)
          return
        }

        if (req.method === 'POST' && url.pathname === '/__admin/api') {
          // CSRF defense: require custom header or Bearer authorization
          if (!req.headers['x-pc-mcp-admin'] && !extractBearerToken(req)) {
            const originHeader = String(req.headers.origin || '')
            if (originHeader) {
              try {
                if (new URL(originHeader).host !== url.host) {
                  sendJson(res, 403, { error: 'Cross-origin request rejected' }, adminSecHeaders)
                  return
                }
              } catch {
                sendJson(res, 403, { error: 'Invalid Origin' }, adminSecHeaders)
                return
              }
            }
          }
          if (!onAdminAction) {
            sendJson(res, 501, { error: 'Admin handler not wired' }, adminSecHeaders)
            return
          }
          try {
            const body = JSON.parse(await readBody(req, 256 * 1024))
            const out = await onAdminAction(body)
            sendJson(res, 200, out, adminSecHeaders)
          } catch (error) {
            sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) }, adminSecHeaders)
          }
          return
        }

        sendJson(res, 404, { error: 'Not Found' }, adminSecHeaders)
        return
      }

      // Gate OAuth & MCP endpoints when user paused MCP service, while keeping /__admin live!
      if (!settings.enabled) {
        sendJson(res, 503, { error: 'service_disabled', error_description: 'PC-MCP service is currently paused.' })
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
        if (sseEntry.clientId && auth.clientId && sseEntry.clientId !== auth.clientId) {
          sendJson(res, 403, { error: 'Session client mismatch' })
          return
        }
        let payload
        try {
          payload = JSON.parse(await readBody(req, MAX_REQUEST_BYTES))
        } catch {
          sendJson(res, 400, jsonRpcError(null, -32700, 'Parse error'))
          return
        }
        if (Array.isArray(payload) && payload.length === 0) {
          sendJson(res, 400, jsonRpcError(null, -32600, 'Empty batch'))
          return
        }
        res.writeHead(202)
        res.end('Accepted')

        const controller = new AbortController()
        inFlight.add(controller)
        try {
          if (Array.isArray(payload)) {
            const batchOut = []
            for (const item of payload) {
              try {
                const out = await dispatchMcpRpc(item, { store, jobs, win32, externalHub, clientName: auth.clientName })
                if (out.response) batchOut.push(out.response)
              } catch (err) {
                batchOut.push(jsonRpcError(item?.id, -32603, err instanceof Error ? err.message : 'Internal error'))
              }
            }
            if (batchOut.length > 0 && !sseEntry.res.writableEnded) {
              sseEntry.res.write(`event: message\ndata: ${JSON.stringify(batchOut)}\n\n`)
            }
          } else {
            let responseObj
            try {
              const out = await dispatchMcpRpc(payload, { store, jobs, win32, externalHub, clientName: auth.clientName })
              responseObj = out.response
            } catch (err) {
              responseObj = jsonRpcError(payload?.id, -32603, err instanceof Error ? err.message : 'Internal error')
            }
            if (responseObj && !sseEntry.res.writableEnded) {
              sseEntry.res.write(`event: message\ndata: ${JSON.stringify(responseObj)}\n\n`)
            }
          }
        } finally {
          inFlight.delete(controller)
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
        const sessionId = String(req.headers['mcp-session-id'] ?? '').trim()
        if (sessionId) {
          const existing = mcpSessions.get(sessionId)
          if (existing && existing.clientId !== auth.clientId) {
            sendJson(res, 403, { error: 'Session client mismatch' })
            return
          }
          mcpSessions.delete(sessionId)
          deletedSessionIds.add(sessionId)
          if (deletedSessionIds.size > MAX_SESSIONS) {
            deletedSessionIds.delete(deletedSessionIds.keys().next().value)
          }
        }
        res.writeHead(204)
        res.end()
        return
      }

      if (req.method === 'GET') {
        const accept = String(req.headers.accept || '')
        const streamableSid = String(req.headers['mcp-session-id'] || '').trim()
        const protoHeader = String(req.headers['mcp-protocol-version'] || '').trim()
        const isStreamableGet = Boolean(streamableSid) || ['2025-06-18', '2025-03-26'].includes(protoHeader)

        if (!accept.includes('text/event-stream')) {
          res.writeHead(405, { Allow: 'GET, POST, DELETE' })
          res.end()
          return
        }

        if (isStreamableGet) {
          if (streamableSid) {
            if (deletedSessionIds.has(streamableSid) || !mcpSessions.has(streamableSid)) {
              sendJson(res, 404, jsonRpcError(null, -32001, 'MCP session not found'))
              return
            }
            const sess = mcpSessions.get(streamableSid)
            if (sess.clientId && sess.clientId !== auth.clientId) {
              sendJson(res, 403, jsonRpcError(null, -32001, 'Session client mismatch'))
              return
            }
          }
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-store, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          })
          res.write(': streamable-http-ready\n\n')
          const keepalive = setInterval(() => {
            if (!res.writableEnded) res.write(': keepalive\n\n')
          }, 20000)
          keepalive.unref?.()
          req.on('close', () => clearInterval(keepalive))
          return
        }

        // Legacy 2024-11-05 HTTP+SSE transport
        while (sseStreams.size >= MAX_SESSIONS) {
          const oldestKey = sseStreams.keys().next().value
          const oldest = sseStreams.get(oldestKey)
          if (oldest) {
            clearInterval(oldest.keepalive)
            try { oldest.res.end() } catch {}
          }
          sseStreams.delete(oldestKey)
        }

        const sseId = randomUUID()
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        })
        const passedKey = url.searchParams.get('key')
        let pathPrefix = String(req.headers['x-forwarded-prefix'] || '').trim().replace(/\/+$/, '')
        if (!pathPrefix) {
          const pubBase = resolvePublicOrigin(req, settings, getDynamicOrigin?.() || '')
          try {
            pathPrefix = new URL(pubBase).pathname.replace(/\/+$/, '')
          } catch {}
        }
        const msgUrl = `${pathPrefix}${sseMessagesPath}?sessionId=${encodeURIComponent(sseId)}${passedKey ? `&key=${encodeURIComponent(passedKey)}` : ''}`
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

      const incomingSid = String(req.headers['mcp-session-id'] || '').trim()
      if (incomingSid && deletedSessionIds.has(incomingSid)) {
        sendJson(res, 404, jsonRpcError(null, -32001, 'MCP session closed'))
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

      if (incomingSid && !mcpSessions.has(incomingSid)) {
        // Transparently re-bind pre-existing sessions across server restarts unless explicitly DELETEd
        mcpSessions.set(incomingSid, { clientId: auth.clientId, protocolVersion: PROTOCOL_VERSION, createdAt: Date.now() })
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
            const out = await dispatchMcpRpc(item, {
              store,
              jobs,
              win32,
              externalHub,
              clientName: auth.clientName,
              onNewSession: registerSession,
            })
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

        const out = await dispatchMcpRpc(payload, {
          store,
          jobs,
          win32,
          externalHub,
          clientName: auth.clientName,
          onNewSession: registerSession,
        })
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
    } catch (fatalErr) {
      if (!res.headersSent) {
        try {
          sendJson(res, 500, { error: 'Internal Server Error' })
        } catch {
          try { res.end() } catch {}
        }
      } else {
        try { res.end() } catch {}
      }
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
