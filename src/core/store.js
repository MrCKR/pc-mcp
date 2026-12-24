import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  ACCESS_TOKEN_TTL_SEC,
  AUTH_CODE_TTL_MS,
  DEFAULT_SETTINGS,
  MAX_AUDIT_ENTRIES,
  MCP_SCOPE,
  REFRESH_TOKEN_TTL_SEC,
  normalizeAccessKey,
  normalizeCustomInstructions,
  normalizeEndpointPath,
  normalizeExternalMcps,
  normalizeInstanceName,
  normalizeNgrokAuthToken,
  normalizeNgrokDomain,
  normalizePublicUrl,
  normalizeTunnelMode,
  normalizeTunnelToken,
  validatePort,
} from './contract.js'

const KEY_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const MAX_CLIENTS = 128
const MAX_TOKENS = 128
const MAX_CSRF_TOKENS = 256
const MAX_AUTH_ATTEMPTS = 12
const MAX_LOOPBACK_ATTEMPTS = 60
const MAX_RATE_BUCKETS = 512
const REFRESH_GRACE_MS = 30_000

export function defaultDataDir() {
  if (process.env.PC_MCP_DATA_DIR) return process.env.PC_MCP_DATA_DIR
  if (process.platform === 'win32' && process.env.APPDATA) {
    return join(process.env.APPDATA, 'pc-mcp')
  }
  return join(homedir(), '.pc-mcp')
}

export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex')
}

export function sha256Base64Url(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('base64url')
}

export function safeEqual(a, b) {
  const digestA = createHash('sha256').update(String(a), 'utf8').digest()
  const digestB = createHash('sha256').update(String(b), 'utf8').digest()
  return timingSafeEqual(digestA, digestB)
}

export function generateRandomAccessKey() {
  const bytes = randomBytes(8)
  let raw = ''
  for (let i = 0; i < 8; i++) {
    raw += KEY_ALPHABET[bytes[i] % KEY_ALPHABET.length]
  }
  return `PC-${raw.slice(0, 4)}-${raw.slice(4)}`
}

function normalizeKeyForCompare(input) {
  return String(input ?? '').trim()
}

function normalizeTunnelName(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  // If user pasted a Cloudflare JWT tunnel token (`eyJ...`) into the Tunnel ID field, allow it cleanly.
  if (trimmed.length > 64 && /^[A-Za-z0-9+/=._-]+$/.test(trimmed)) {
    return trimmed.slice(0, 2048)
  }
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(trimmed)) {
    throw new Error('隧道名称只能包含字母、数字、点、下划线和连字符。')
  }
  return trimmed
}

function normalizeTunnelBin(value) {
  if (typeof value !== 'string' || !value.trim()) return 'cloudflared'
  const trimmed = value.trim()
  if (trimmed.includes('\0') || trimmed.length > 260) {
    throw new Error('cloudflared 路径无效。')
  }
  return trimmed
}

function normalizeBindHost(value) {
  if (value === undefined || value === null || value === '') return '127.0.0.1'
  const trimmed = String(value).trim()
  if (trimmed === '127.0.0.1' || trimmed === '0.0.0.0' || trimmed === '::' || trimmed === '::1' || trimmed === 'localhost') {
    return trimmed === 'localhost' ? '127.0.0.1' : trimmed
  }
  if (isIP(trimmed) !== 0) return trimmed
  throw new Error(`无效的监听地址：${trimmed}（支持 127.0.0.1、0.0.0.0、:: 或有效本机 IP）`)
}

export function validateSettings(raw, current = DEFAULT_SETTINGS) {
  const merged = { ...current, ...(raw && typeof raw === 'object' ? raw : {}) }
  const accessKey = normalizeAccessKey(merged.accessKey) || current.accessKey || generateRandomAccessKey()
  const bindHost = normalizeBindHost(merged.bindHost)
  const waitMs = Number(merged.defaultShellWaitMs)
  return {
    enabled: merged.enabled !== false,
    instanceName: normalizeInstanceName(merged.instanceName),
    endpointPath: normalizeEndpointPath(merged.endpointPath),
    customInstructions: normalizeCustomInstructions(merged.customInstructions),
    port: validatePort(merged.port ?? DEFAULT_SETTINGS.port),
    bindHost,
    publicUrl: normalizePublicUrl(merged.publicUrl ?? ''),
    customPublicUrl: normalizePublicUrl(merged.customPublicUrl ?? ''),
    accessKey,
    allowQueryKey: merged.allowQueryKey !== false,
    tunnelMode: normalizeTunnelMode(merged.tunnelMode),
    tunnelName: normalizeTunnelName(merged.tunnelName ?? ''),
    tunnelToken: normalizeTunnelToken(merged.tunnelToken ?? ''),
    tunnelBin: normalizeTunnelBin(merged.tunnelBin ?? 'cloudflared'),
    ngrokAuthToken: normalizeNgrokAuthToken(merged.ngrokAuthToken ?? ''),
    ngrokDomain: normalizeNgrokDomain(merged.ngrokDomain ?? ''),
    autoStart: Boolean(merged.autoStart),
    defaultShellWaitMs: Number.isFinite(waitMs) ? Math.min(120000, Math.max(1000, Math.round(waitMs))) : 25000,
    externalMcps: normalizeExternalMcps(merged.externalMcps),
  }
}

async function atomicWriteJson(filePath, data) {
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`
  const payload = JSON.stringify(data, null, 2) + '\n'
  try {
    await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 })
    let lastErr = null
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rename(tempPath, filePath)
        return
      } catch (err) {
        lastErr = err
        if (err && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code) && attempt < 4) {
          await new Promise(r => setTimeout(r, 25 * (attempt + 1)))
          continue
        }
        throw err
      }
    }
    if (lastErr) throw lastErr
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

function readJsonState(filePath) {
  if (!existsSync(filePath)) return { exists: false, data: null }
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
    return { exists: true, data: JSON.parse(raw) }
  } catch {
    return { exists: true, data: null }
  }
}

function isLoopbackIp(ip) {
  const s = String(ip || '')
  return !s || s === '127.0.0.1' || s === '::1' || s === '::ffff:127.0.0.1' || s === 'local'
}

export function openPcMcpStore(dataDir = defaultDataDir()) {
  mkdirSync(dataDir, { recursive: true })
  const settingsPath = join(dataDir, 'settings.json')
  const authPath = join(dataDir, 'oauth.json')

  let settings = validateSettings(DEFAULT_SETTINGS, DEFAULT_SETTINGS)
  const settingsState = readJsonState(settingsPath)
  if (settingsState.data && typeof settingsState.data === 'object') {
    try {
      settings = validateSettings(settingsState.data, settings)
    } catch {
      // Salvage valid fields individually (especially preserving accessKey!) instead of resetting all settings.
      for (const [k, v] of Object.entries(settingsState.data)) {
        try {
          settings = validateSettings({ [k]: v }, settings)
        } catch {}
      }
    }
  }

  const authState = readJsonState(authPath)
  let clients = Array.isArray(authState.data?.clients)
    ? authState.data.clients.filter(c => c && typeof c.clientId === 'string' && Array.isArray(c.redirectUris))
    : []
  let tokens = Array.isArray(authState.data?.tokens)
    ? authState.data.tokens.filter(t => t && typeof t.accessHash === 'string' && typeof t.clientId === 'string')
    : []

  const authCodes = new Map()
  const csrfTokens = new Map()
  const rateBuckets = new Map()
  const rotatedRefreshCache = new Map()
  const auditLog = []
  let writeQueue = Promise.resolve()

  function enqueue(fn) {
    const next = writeQueue.then(fn)
    writeQueue = next.catch(() => {})
    return next
  }

  function pruneTokens(now = Date.now()) {
    tokens = tokens.filter(t => (t.refreshExpiresAt ?? t.accessExpiresAt ?? 0) > now)
    for (const [hash, entry] of rotatedRefreshCache) {
      if (entry.expiresAt <= now) rotatedRefreshCache.delete(hash)
    }
  }

  function persistSettings() {
    return enqueue(() => atomicWriteJson(settingsPath, settings))
  }

  function persistAuth() {
    pruneTokens()
    return enqueue(() => atomicWriteJson(authPath, { version: 1, clients, tokens }))
  }

  // Only auto-create settings.json when it truly did not exist on disk yet (never overwrite an existing locked/corrupted file).
  if (!settingsState.exists || (settingsState.data && !settingsState.data.accessKey)) {
    persistSettings().catch(() => {})
  }

  function getRateBucket(clientIp = 'local', now = Date.now()) {
    const key = String(clientIp || 'local').slice(0, 96)
    let bucket = rateBuckets.get(key)
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + 60_000 }
      rateBuckets.set(key, bucket)
      if (rateBuckets.size > MAX_RATE_BUCKETS) {
        const oldest = rateBuckets.keys().next().value
        rateBuckets.delete(oldest)
      }
    }
    return { key, bucket, limit: isLoopbackIp(key) ? MAX_LOOPBACK_ATTEMPTS : MAX_AUTH_ATTEMPTS }
  }

  function isRateLimited(clientIp = 'local') {
    const { bucket, limit } = getRateBucket(clientIp)
    return bucket.count >= limit
  }

  function recordAuthFailure(clientIp = 'local') {
    const { bucket } = getRateBucket(clientIp)
    bucket.count += 1
  }

  function clearAuthFailure(clientIp = 'local') {
    rateBuckets.delete(String(clientIp || 'local').slice(0, 96))
  }

  function verifyFixedAccessKey(candidate, { caseInsensitive = false, clientIp = 'local' } = {}) {
    if (isRateLimited(clientIp)) {
      return { ok: false, rateLimited: true, error: '尝试次数过多，请 1 分钟后再试。' }
    }
    const expected = normalizeKeyForCompare(settings.accessKey)
    const input = normalizeKeyForCompare(candidate)
    if (!expected || !input) return { ok: false, error: '请输入连接密码。' }
    const matched = caseInsensitive
      ? safeEqual(expected.toUpperCase(), input.toUpperCase())
      : safeEqual(expected, input)
    if (!matched) {
      const strip = s => s.replace(/-/g, '').toUpperCase()
      if (caseInsensitive && expected.startsWith('PC-') && safeEqual(strip(expected), strip(input))) {
        clearAuthFailure(clientIp)
        return { ok: true }
      }
      recordAuthFailure(clientIp)
      return { ok: false, error: '连接密码不正确。' }
    }
    clearAuthFailure(clientIp)
    return { ok: true }
  }

  function createCsrfToken() {
    const now = Date.now()
    for (const [k, exp] of csrfTokens) {
      if (exp <= now) csrfTokens.delete(k)
    }
    while (csrfTokens.size >= MAX_CSRF_TOKENS) {
      const oldest = csrfTokens.keys().next().value
      csrfTokens.delete(oldest)
    }
    const token = randomBytes(18).toString('base64url')
    csrfTokens.set(token, now + 15 * 60 * 1000)
    return token
  }

  function consumeCsrfToken(token) {
    if (typeof token !== 'string' || !csrfTokens.has(token)) return false
    const exp = csrfTokens.get(token)
    csrfTokens.delete(token)
    return exp > Date.now()
  }

  function trimClientsPreservingAuthorized() {
    if (clients.length <= MAX_CLIENTS) return
    const authorized = clients.filter(c => c.authorized)
    const pending = clients.filter(c => !c.authorized)
    if (authorized.length >= MAX_CLIENTS) {
      clients = authorized.slice(-MAX_CLIENTS)
    } else {
      const keepPending = pending.slice(-(MAX_CLIENTS - authorized.length))
      clients = [...authorized, ...keepPending]
    }
  }

  function registerClient({ clientName, redirectUris, tokenEndpointAuthMethod }) {
    const clientId = `pcmcp_${randomBytes(12).toString('hex')}`
    const clientSecret = tokenEndpointAuthMethod === 'none' ? '' : randomBytes(24).toString('base64url')
    const record = {
      clientId,
      clientName: String(clientName || 'Remote MCP Client').slice(0, 120),
      redirectUris,
      secretHash: clientSecret ? sha256Hex(clientSecret) : '',
      tokenEndpointAuthMethod: tokenEndpointAuthMethod || (clientSecret ? 'client_secret_post' : 'none'),
      authorized: false,
      createdAt: Date.now(),
    }
    clients.push(record)
    trimClientsPreservingAuthorized()
    persistAuth().catch(() => {})
    return { record, clientSecret }
  }

  function findClient(clientId) {
    return clients.find(c => c.clientId === clientId) || null
  }

  function ensureClientForAuthorize({ clientId, redirectUri }) {
    const existing = findClient(clientId)
    if (existing) return existing
    if (typeof clientId === 'string' && clientId.length >= 3 && clientId.length <= 160) {
      const auto = {
        clientId,
        clientName: clientId,
        redirectUris: [redirectUri],
        secretHash: '',
        tokenEndpointAuthMethod: 'none',
        authorized: false,
        createdAt: Date.now(),
      }
      clients.push(auto)
      trimClientsPreservingAuthorized()
      return auto
    }
    return null
  }

  function issueAuthCode({ clientId, redirectUri, codeChallenge, scope, resource }) {
    const now = Date.now()
    for (const [k, v] of authCodes) {
      if (v.expiresAt <= now) authCodes.delete(k)
    }
    const client = findClient(clientId)
    if (client && !client.authorized) {
      client.authorized = true
      persistAuth().catch(() => {})
    }
    const code = randomBytes(24).toString('base64url')
    authCodes.set(code, {
      clientId,
      redirectUri,
      codeChallenge: codeChallenge || '',
      scope: scope || MCP_SCOPE,
      resource: resource || '',
      expiresAt: now + AUTH_CODE_TTL_MS,
    })
    return code
  }

  function consumeAuthCode(code) {
    if (typeof code !== 'string') return null
    const entry = authCodes.get(code)
    if (!entry) return null
    authCodes.delete(code)
    if (entry.expiresAt <= Date.now()) return null
    return entry
  }

  async function issueTokenPair({ clientId, clientName, scope }) {
    const now = Date.now()
    pruneTokens(now)
    const accessToken = `pcmcp_at_${randomBytes(28).toString('base64url')}`
    const refreshToken = `pcmcp_rt_${randomBytes(28).toString('base64url')}`
    const record = {
      id: randomBytes(8).toString('hex'),
      clientId,
      clientName: clientName || findClient(clientId)?.clientName || clientId,
      scope: scope || MCP_SCOPE,
      accessHash: sha256Hex(accessToken),
      refreshHash: sha256Hex(refreshToken),
      createdAt: now,
      lastUsedAt: now,
      accessExpiresAt: now + ACCESS_TOKEN_TTL_SEC * 1000,
      refreshExpiresAt: now + REFRESH_TOKEN_TTL_SEC * 1000,
    }
    tokens.push(record)
    if (tokens.length > MAX_TOKENS) {
      tokens = tokens.slice(-MAX_TOKENS)
    }
    await persistAuth()
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope: record.scope,
    }
  }

  function findRefreshTokenClient(refreshToken) {
    if (typeof refreshToken !== 'string' || !refreshToken) return null
    const hash = sha256Hex(refreshToken)
    const found = tokens.find(t => safeEqual(t.refreshHash, hash))
    if (found) return findClient(found.clientId)
    const graced = rotatedRefreshCache.get(hash)
    if (graced && graced.expiresAt > Date.now()) return findClient(graced.clientId)
    return null
  }

  async function rotateRefreshToken({ refreshToken, clientId }) {
    if (typeof refreshToken !== 'string' || !refreshToken) return null
    const now = Date.now()
    pruneTokens(now)
    const hash = sha256Hex(refreshToken)

    // Idempotent 30s grace window in case a mobile/cloud client retries a dropped refresh response
    const graced = rotatedRefreshCache.get(hash)
    if (graced && graced.expiresAt > now) {
      if (clientId && graced.clientId !== clientId) return null
      return graced.tokenPair
    }

    const idx = tokens.findIndex(t => safeEqual(t.refreshHash, hash))
    if (idx === -1) return null
    const current = tokens[idx]
    if ((current.refreshExpiresAt ?? 0) <= now) {
      tokens.splice(idx, 1)
      await persistAuth()
      return null
    }
    if (clientId && current.clientId !== clientId) return null
    tokens.splice(idx, 1)
    const tokenPair = await issueTokenPair({
      clientId: current.clientId,
      clientName: current.clientName,
      scope: current.scope,
    })
    rotatedRefreshCache.set(hash, {
      clientId: current.clientId,
      tokenPair,
      expiresAt: now + REFRESH_GRACE_MS,
    })
    return tokenPair
  }

  function verifyRequestCredential({ bearer = '', queryKey = '', clientIp = 'local' } = {}) {
    if (isRateLimited(clientIp)) {
      return null
    }
    // 1. Direct Access Key via Authorization: Bearer <accessKey>
    if (bearer && safeEqual(bearer, settings.accessKey)) {
      clearAuthFailure(clientIp)
      return { clientId: 'direct-key', clientName: 'Direct Access Key', scope: MCP_SCOPE }
    }
    // 2. OAuth 2.1 issued access token
    if (bearer) {
      const now = Date.now()
      const hash = sha256Hex(bearer)
      const found = tokens.find(t => safeEqual(t.accessHash, hash))
      if (found && (found.accessExpiresAt ?? 0) > now) {
        found.lastUsedAt = now
        clearAuthFailure(clientIp)
        return {
          tokenId: found.id,
          clientId: found.clientId,
          clientName: found.clientName,
          scope: found.scope,
        }
      }
    }
    // 3. Optional ?key=<accessKey> query parameter for ultra-simple webhook/agent clients
    if (queryKey && settings.allowQueryKey && safeEqual(queryKey, settings.accessKey)) {
      clearAuthFailure(clientIp)
      return { clientId: 'url-key', clientName: 'URL Key Client', scope: MCP_SCOPE }
    }
    if (bearer || queryKey) {
      recordAuthFailure(clientIp)
    }
    return null
  }

  async function revokeToken(tokenId) {
    const before = tokens.length
    tokens = tokens.filter(t => t.id !== tokenId)
    if (tokens.length !== before) await persistAuth()
    return tokens.length !== before
  }

  async function revokeAllTokens() {
    tokens = []
    authCodes.clear()
    rotatedRefreshCache.clear()
    await persistAuth()
  }

  async function regenerateAccessKey() {
    settings = { ...settings, accessKey: generateRandomAccessKey() }
    rateBuckets.clear()
    await persistSettings()
    return settings.accessKey
  }

  async function updateSettings(patch) {
    const prevKey = settings.accessKey
    const next = validateSettings(patch, settings)
    settings = next
    if (next.accessKey !== prevKey) {
      rateBuckets.clear()
    }
    await persistSettings()
    return settings
  }

  function recordAudit(entry) {
    auditLog.unshift({
      time: Date.now(),
      tool: String(entry.tool || ''),
      client: String(entry.client || ''),
      ok: Boolean(entry.ok),
      durationMs: Number(entry.durationMs) || 0,
      summary: String(entry.summary || '').slice(0, 220),
    })
    if (auditLog.length > MAX_AUDIT_ENTRIES) {
      auditLog.length = MAX_AUDIT_ENTRIES
    }
  }

  function listActiveTokens() {
    const now = Date.now()
    pruneTokens(now)
    return tokens.map(t => ({
      id: t.id,
      clientId: t.clientId,
      clientName: t.clientName,
      createdAt: t.createdAt,
      lastUsedAt: t.lastUsedAt,
      accessExpiresAt: t.accessExpiresAt,
    }))
  }

  return {
    dataDir,
    getSettings: () => ({ ...settings, externalMcps: settings.externalMcps.map(m => ({ ...m })) }),
    updateSettings,
    regenerateAccessKey,
    verifyFixedAccessKey,
    isRateLimited,
    createCsrfToken,
    consumeCsrfToken,
    registerClient,
    findClient,
    findRefreshTokenClient,
    ensureClientForAuthorize,
    issueAuthCode,
    consumeAuthCode,
    issueTokenPair,
    rotateRefreshToken,
    verifyRequestCredential,
    revokeToken,
    revokeAllTokens,
    listActiveTokens,
    recordAudit,
    getAuditLog: () => [...auditLog],
    flush: () => writeQueue,
  }
}
