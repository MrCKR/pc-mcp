import { MCP_SCOPE } from './contract.js'
import { safeEqual, sha256Base64Url, sha256Hex } from './store.js'

const FORBIDDEN_REDIRECT_SCHEMES = new Set(['http:', 'javascript:', 'data:', 'file:', 'vbscript:', 'about:', 'blob:'])
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const OAUTH_HIDDEN_KEYS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'code_challenge',
  'code_challenge_method',
  'scope',
  'state',
  'resource',
]

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function sendJson(res, status, data, extraHeaders = {}, method = 'GET') {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    ...extraHeaders,
  })
  if (method === 'HEAD') res.end()
  else res.end(body)
}

function buildFormActionCsp(redirectUri = '') {
  const allowed = ["'self'", 'https:', 'http://localhost:*', 'http://127.0.0.1:*', 'http://[::1]:*']
  if (redirectUri) {
    try {
      const parsed = new URL(redirectUri)
      if (!FORBIDDEN_REDIRECT_SCHEMES.has(parsed.protocol) && parsed.protocol !== 'https:' && /^[a-z][a-z0-9+.-]*:$/i.test(parsed.protocol)) {
        allowed.push(parsed.protocol)
      }
    } catch {}
  }
  return `default-src 'none'; style-src 'unsafe-inline'; form-action ${allowed.join(' ')}; frame-ancestors 'none'`
}

function sendHtml(res, status, html, redirectUri = '') {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': buildFormActionCsp(redirectUri),
  })
  res.end(html)
}

export function isValidRedirectUri(uri) {
  if (typeof uri !== 'string') return false
  let parsed
  try {
    parsed = new URL(uri)
  } catch {
    return false
  }
  if (parsed.hash) return false
  if (parsed.protocol === 'https:') return true
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) return true
  // RFC 8252 §7.1 native/mobile private-use custom URI schemes (e.g. cursor://, vscode://, claude://)
  if (!FORBIDDEN_REDIRECT_SCHEMES.has(parsed.protocol) && /^[a-z][a-z0-9+.-]*:$/i.test(parsed.protocol)) {
    return true
  }
  return false
}

function matchesRegisteredRedirectUri(requestedUri, registeredUris = []) {
  if (!Array.isArray(registeredUris) || registeredUris.length === 0) return false
  if (registeredUris.includes(requestedUri)) return true
  // RFC 8252 §7.3 allows dynamic port selection on loopback HTTP redirect URIs
  try {
    const reqUrl = new URL(requestedUri)
    if (reqUrl.protocol === 'http:' && LOOPBACK_HOSTS.has(reqUrl.hostname)) {
      return registeredUris.some(reg => {
        try {
          const regUrl = new URL(reg)
          return regUrl.protocol === 'http:'
            && regUrl.hostname === reqUrl.hostname
            && regUrl.pathname === reqUrl.pathname
        } catch {
          return false
        }
      })
    }
  } catch {}
  return false
}

function pickOAuthHiddenFields(source = {}) {
  const out = {}
  for (const key of OAUTH_HIDDEN_KEYS) {
    if (source[key] !== undefined && source[key] !== '') {
      out[key] = String(source[key])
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

function detectRequestHttps(req) {
  const xfp = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
  if (xfp === 'https') return true
  const cfVisitor = String(req?.headers?.['cf-visitor'] || '')
  if (/"scheme"\s*:\s*"https"/i.test(cfVisitor)) return true
  const forwarded = String(req?.headers?.forwarded || '')
  if (/proto=https/i.test(forwarded)) return true
  return false
}

function isDirectLoopbackRequest(req) {
  if (!req?.headers) return false
  if (req.headers['x-forwarded-host'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-proto']) {
    return false
  }
  const host = String(req.headers.host || '').trim()
  if (!host) return false
  try {
    const parsed = new URL(`http://${host}`)
    return LOOPBACK_HOSTS.has(parsed.hostname)
  } catch {
    return false
  }
}

export function resolvePublicOrigin(req, settings, dynamicOrigin = '') {
  if (['quick', 'ngrok', 'tailscale'].includes(settings.tunnelMode)) {
    if (dynamicOrigin) return dynamicOrigin.replace(/\/+$/, '')
    if (settings.tunnelMode === 'ngrok' && settings.ngrokDomain) {
      return `https://${settings.ngrokDomain}`.replace(/\/+$/, '')
    }
  }
  if (settings.tunnelMode === 'named' && settings.publicUrl) {
    return settings.publicUrl.replace(/\/+$/, '')
  }
  if (settings.tunnelMode === 'none' && (settings.customPublicUrl || settings.publicUrl)) {
    return (settings.customPublicUrl || settings.publicUrl).replace(/\/+$/, '')
  }
  if (settings.publicUrl) return settings.publicUrl.replace(/\/+$/, '')
  const isHttps = detectRequestHttps(req)
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || `127.0.0.1:${settings.port}`).split(',')[0].trim()
  return `${isHttps ? 'https' : 'http'}://${host}`
}

function splitOriginAndBasePath(publicBase) {
  try {
    const u = new URL(publicBase)
    return { origin: u.origin, basePath: u.pathname.replace(/\/+$/, '') }
  } catch {
    return { origin: publicBase, basePath: '' }
  }
}

function authorizePage({ instanceName, clientName, redirectHost, csrf, hiddenFields, error }) {
  const cleanHidden = pickOAuthHiddenFields(hiddenFields)
  const hiddenInputs = Object.entries(cleanHidden)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`)
    .join('\n')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>连接到「${escapeHtml(instanceName)}」· PC-MCP</title>
<style>
  :root { color-scheme: dark; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0d12; color: #eef2f7; padding: 20px; }
  .card { width: 100%; max-width: 400px; background: #141821; border: 1px solid #262d3d; border-radius: 16px; padding: 24px; box-sizing: border-box; box-shadow: 0 18px 50px rgba(0,0,0,.5); }
  .badge { display: inline-block; font-size: 11px; font-weight: 600; color: #60a5fa; background: rgba(59,130,246,.14); border: 1px solid rgba(59,130,246,.3); padding: 3px 9px; border-radius: 999px; margin-bottom: 10px; }
  h1 { font-size: 18px; margin: 0 0 6px; }
  p { font-size: 13px; line-height: 1.55; color: #9aa5b8; margin: 0 0 14px; }
  .meta { background: #0e1118; border: 1px solid #202634; border-radius: 10px; padding: 11px 12px; font-size: 12.5px; margin-bottom: 16px; }
  .meta div { margin: 4px 0; word-break: break-all; }
  .meta span { color: #7d889c; }
  label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
  input[type=password], input[type=text] { width: 100%; box-sizing: border-box; padding: 11px 12px; font-size: 16px; letter-spacing: 1px; border-radius: 10px; border: 1px solid #323c4e; background: #0b0d12; color: #fff; text-align: center; }
  input:focus { outline: 2px solid #3b82f6; border-color: #3b82f6; }
  .err { background: rgba(239,68,68,.14); border: 1px solid rgba(239,68,68,.45); color: #fca5a5; padding: 10px 12px; border-radius: 9px; font-size: 13px; margin-bottom: 14px; }
  .actions { display: flex; gap: 10px; margin-top: 16px; }
  button { flex: 1; padding: 11px 14px; border-radius: 10px; border: 0; font-size: 14px; font-weight: 600; cursor: pointer; }
  .approve { background: #3b82f6; color: #fff; }
  .deny { background: #232936; color: #cbd5e1; }
</style>
</head>
<body>
  <main class="card">
    <span class="badge">PC-MCP 远端控制授权</span>
    <h1>允许访问「${escapeHtml(instanceName)}」</h1>
    <p>输入电脑右下角 PC-MCP 面板中的<strong>连接密码</strong>以授权访问全机工具。</p>
    <div class="meta">
      <div><span>请求客户端：</span>${escapeHtml(clientName)}</div>
      <div><span>回调目标：</span>${escapeHtml(redirectHost)}</div>
    </div>
    ${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
      ${hiddenInputs}
      <label for="access_key">连接密码</label>
      <input id="access_key" name="access_key" type="password" placeholder="例如 PC-XXXX-XXXX 或自定义密码" autocomplete="current-password" autofocus>
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny" formnovalidate>拒绝</button>
        <button class="approve" type="submit" name="decision" value="approve">允许连接</button>
      </div>
    </form>
  </main>
</body>
</html>`
}

export function protectedResourceMetadata(publicBase, endpointPath) {
  const { origin, basePath } = splitOriginAndBasePath(publicBase)
  const issuer = `${origin}${basePath}`
  return {
    resource: `${issuer}${endpointPath}`,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [MCP_SCOPE],
  }
}

export function authorizationServerMetadata(publicBase) {
  const { origin, basePath } = splitOriginAndBasePath(publicBase)
  const issuer = `${origin}${basePath}`
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [MCP_SCOPE],
  }
}

function parseFormOrJson(raw, contentType) {
  if (String(contentType || '').includes('application/json')) {
    return JSON.parse(raw || '{}')
  }
  return Object.fromEntries(new URLSearchParams(raw || ''))
}

function parseBasicClientAuth(req) {
  const header = String(req.headers.authorization || '')
  const match = header.match(/^Basic\s+(.+)$/i)
  if (!match) return null
  try {
    const decoded = Buffer.from(match[1].trim(), 'base64').toString('utf8')
    const idx = decoded.indexOf(':')
    if (idx < 0) return null
    return {
      clientId: decodeURIComponent(decoded.slice(0, idx)),
      clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
    }
  } catch {
    return null
  }
}

export async function handleOAuthRequest({ req, res, url, readBody, store, getDynamicOrigin }) {
  const settings = store.getSettings()
  const publicBase = resolvePublicOrigin(req, settings, getDynamicOrigin?.() || '')
  const pathname = url.pathname
  const clientIp = extractClientIp(req)
  const isGetOrHead = req.method === 'GET' || req.method === 'HEAD'

  if (isGetOrHead && (pathname === '/.well-known/oauth-protected-resource' || pathname.startsWith('/.well-known/oauth-protected-resource/'))) {
    sendJson(res, 200, protectedResourceMetadata(publicBase, settings.endpointPath), {}, req.method)
    return true
  }

  if (
    isGetOrHead
    && (
      pathname === '/.well-known/oauth-authorization-server'
      || pathname.startsWith('/.well-known/oauth-authorization-server/')
      || pathname === '/.well-known/openid-configuration'
      || pathname.startsWith('/.well-known/openid-configuration/')
      || pathname === `${settings.endpointPath}/.well-known/openid-configuration`
    )
  ) {
    sendJson(res, 200, authorizationServerMetadata(publicBase), {}, req.method)
    return true
  }

  if (pathname === '/oauth/register') {
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return true
    }
    if (store.isRateLimited?.(clientIp)) {
      sendJson(res, 429, { error: 'slow_down', error_description: 'Too many requests.' })
      return true
    }
    let body
    try {
      body = JSON.parse(await readBody(req, 64 * 1024))
    } catch {
      sendJson(res, 400, { error: 'invalid_client_metadata', error_description: 'Invalid JSON payload.' })
      return true
    }
    const redirectUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.filter(isValidRedirectUri) : []
    if (redirectUris.length === 0) {
      sendJson(res, 400, { error: 'invalid_redirect_uri', error_description: 'At least one valid https, loopback, or app URI scheme redirect_uri is required.' })
      return true
    }
    const authMethod = ['none', 'client_secret_post', 'client_secret_basic'].includes(body?.token_endpoint_auth_method)
      ? body.token_endpoint_auth_method
      : 'none'
    const { record, clientSecret } = store.registerClient({
      clientName: body?.client_name || 'MCP Client',
      redirectUris,
      tokenEndpointAuthMethod: authMethod,
    })
    sendJson(res, 201, {
      client_id: record.clientId,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(record.createdAt / 1000),
      client_name: record.clientName,
      redirect_uris: record.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: record.tokenEndpointAuthMethod,
    })
    return true
  }

  if (pathname === '/oauth/authorize') {
    if (req.method === 'GET') {
      const q = Object.fromEntries(url.searchParams.entries())
      const clientId = String(q.client_id || '').trim()
      const redirectUri = String(q.redirect_uri || '').trim()
      const responseType = String(q.response_type || 'code').trim()
      const codeChallenge = String(q.code_challenge || '').trim()
      const codeChallengeMethod = String(q.code_challenge_method || 'S256').trim()
      if (!clientId || !isValidRedirectUri(redirectUri)) {
        sendHtml(res, 400, '<h1>400 Invalid OAuth Request</h1><p>Missing valid client_id or redirect_uri.</p>')
        return true
      }
      const client = store.ensureClientForAuthorize({ clientId, redirectUri })
      if (!client || !matchesRegisteredRedirectUri(redirectUri, client.redirectUris)) {
        sendHtml(res, 400, '<h1>400 Invalid Redirect URI</h1><p>redirect_uri does not match registered client configuration.</p>')
        return true
      }
      const isConfidential = Boolean(client.secretHash)
      if (responseType !== 'code' || (!codeChallenge && !isConfidential) || (codeChallenge && codeChallengeMethod !== 'S256')) {
        const back = new URL(redirectUri)
        back.searchParams.set('error', 'invalid_request')
        back.searchParams.set('error_description', 'OAuth 2.1 requires response_type=code with PKCE S256.')
        if (q.state) back.searchParams.set('state', q.state)
        res.writeHead(302, { Location: back.toString() })
        res.end()
        return true
      }
      const csrf = store.createCsrfToken()
      const parsedRedirect = new URL(redirectUri)
      const redirectHost = parsedRedirect.host || `${parsedRedirect.protocol}//${parsedRedirect.pathname}`
      sendHtml(res, 200, authorizePage({
        instanceName: settings.instanceName,
        clientName: client.clientName || clientId,
        redirectHost,
        csrf,
        hiddenFields: {
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: responseType,
          code_challenge: codeChallenge,
          code_challenge_method: codeChallenge ? codeChallengeMethod : '',
          scope: q.scope || MCP_SCOPE,
          state: q.state || '',
          resource: q.resource || '',
        },
      }), redirectUri)
      return true
    }

    if (req.method === 'POST') {
      const form = Object.fromEntries(new URLSearchParams(await readBody(req, 64 * 1024)))
      const clientId = String(form.client_id || '').trim()
      const redirectUri = String(form.redirect_uri || '').trim()
      if (!clientId || !isValidRedirectUri(redirectUri)) {
        sendHtml(res, 400, '<h1>400 Invalid Request</h1>')
        return true
      }
      const client = store.ensureClientForAuthorize({ clientId, redirectUri })
      if (!client || !matchesRegisteredRedirectUri(redirectUri, client.redirectUris)) {
        sendHtml(res, 400, '<h1>400 Invalid Redirect URI</h1>')
        return true
      }
      const parsedRedirect = new URL(redirectUri)
      const redirectHost = parsedRedirect.host || `${parsedRedirect.protocol}//${parsedRedirect.pathname}`
      const safeHidden = pickOAuthHiddenFields(form)

      if (!store.consumeCsrfToken(form.csrf)) {
        const csrf = store.createCsrfToken()
        sendHtml(res, 403, authorizePage({
          instanceName: settings.instanceName,
          clientName: client.clientName || clientId,
          redirectHost,
          csrf,
          hiddenFields: safeHidden,
          error: '页面会话已过期，请重新输入连接密码。',
        }), redirectUri)
        return true
      }
      if (form.decision === 'deny') {
        const back = new URL(redirectUri)
        back.searchParams.set('error', 'access_denied')
        if (form.state) back.searchParams.set('state', form.state)
        res.writeHead(302, { Location: back.toString() })
        res.end()
        return true
      }
      const check = store.verifyFixedAccessKey(form.access_key, { caseInsensitive: true, clientIp })
      if (!check.ok) {
        const csrf = store.createCsrfToken()
        sendHtml(res, 401, authorizePage({
          instanceName: settings.instanceName,
          clientName: client.clientName || clientId,
          redirectHost,
          csrf,
          hiddenFields: safeHidden,
          error: check.error,
        }), redirectUri)
        return true
      }
      const code = store.issueAuthCode({
        clientId,
        redirectUri,
        codeChallenge: form.code_challenge || '',
        scope: form.scope || MCP_SCOPE,
        resource: form.resource || '',
      })
      const back = new URL(redirectUri)
      back.searchParams.set('code', code)
      if (form.state) back.searchParams.set('state', form.state)
      res.writeHead(302, { Location: back.toString() })
      res.end()
      return true
    }

    res.writeHead(405, { Allow: 'GET, POST' })
    res.end()
    return true
  }

  if (pathname === '/oauth/token') {
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' })
      res.end()
      return true
    }
    if (store.isRateLimited?.(clientIp)) {
      sendJson(res, 429, { error: 'slow_down', error_description: 'Too many authentication attempts.' })
      return true
    }
    let params
    try {
      params = parseFormOrJson(await readBody(req, 64 * 1024), req.headers['content-type'])
    } catch {
      sendJson(res, 400, { error: 'invalid_request' })
      return true
    }
    const basic = parseBasicClientAuth(req)
    const clientId = String(basic?.clientId || params.client_id || '').trim()
    const clientSecret = String(basic?.clientSecret || params.client_secret || '').trim()

    const verifyConfidentialClient = recordClient => {
      if (!recordClient?.secretHash) return true
      if (!clientSecret || !safeEqual(recordClient.secretHash, sha256Hex(clientSecret))) {
        sendJson(res, 401, { error: 'invalid_client' }, { 'WWW-Authenticate': 'Basic realm="pc-mcp"' })
        return false
      }
      return true
    }

    const grantType = String(params.grant_type || '').trim()
    if (grantType === 'authorization_code') {
      const authCode = store.consumeAuthCode(String(params.code || ''))
      if (!authCode) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'Authorization code is invalid or expired.' })
        return true
      }
      if (clientId && authCode.clientId !== clientId) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch.' })
        return true
      }
      const authoritativeClient = store.findClient(authCode.clientId)
      if (!verifyConfidentialClient(authoritativeClient)) return true

      if (params.redirect_uri && params.redirect_uri !== authCode.redirectUri) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch.' })
        return true
      }
      if (authCode.codeChallenge || !authoritativeClient?.secretHash) {
        const verifier = String(params.code_verifier || '')
        if (!verifier || !authCode.codeChallenge || !safeEqual(sha256Base64Url(verifier), authCode.codeChallenge)) {
          sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE code_verifier check failed.' })
          return true
        }
      }
      const tokenPair = await store.issueTokenPair({
        clientId: authCode.clientId,
        clientName: authoritativeClient?.clientName || authCode.clientId,
        scope: authCode.scope,
      })
      sendJson(res, 200, tokenPair)
      return true
    }

    if (grantType === 'refresh_token') {
      const rawRefresh = String(params.refresh_token || '')
      const authoritativeClient = store.findRefreshTokenClient?.(rawRefresh) || (clientId ? store.findClient(clientId) : null)
      if (!verifyConfidentialClient(authoritativeClient)) return true

      const rotated = await store.rotateRefreshToken({
        refreshToken: rawRefresh,
        clientId: clientId || undefined,
      })
      if (!rotated) {
        sendJson(res, 400, { error: 'invalid_grant', error_description: 'Refresh token is invalid or expired.' })
        return true
      }
      sendJson(res, 200, rotated)
      return true
    }

    sendJson(res, 400, { error: 'unsupported_grant_type' })
    return true
  }

  return false
}
