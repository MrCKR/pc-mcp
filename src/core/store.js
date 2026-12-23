import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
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
  validatePort,
} from './contract.js'

const KEY_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const MAX_CLIENTS = 128
const MAX_TOKENS = 128
const MAX_AUTH_ATTEMPTS = 12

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
  const left = Buffer.from(String(a), 'utf8')
  const right = Buffer.from(String(b), 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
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

export function validateSettings(raw, current = DEFAULT_SETTINGS) {
  const merged = { ...current, ...(raw && typeof raw === 'object' ? raw : {}) }
  const accessKey = normalizeAccessKey(merged.accessKey) || current.accessKey || generateRandomAccessKey()
  const bindHost = merged.bindHost === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1'
  const waitMs = Number(merged.defaultShellWaitMs)
  return {
    enabled: merged.enabled !== false,
    instanceName: normalizeInstanceName(merged.instanceName),
    endpointPath: normalizeEndpointPath(merged.endpointPath),
    customInstructions: normalizeCustomInstructions(merged.customInstructions),
    port: validatePort(merged.port ?? DEFAULT_SETTINGS.port),
    bindHost,
    publicUrl: normalizePublicUrl(merged.publicUrl ?? ''),
    accessKey,
    allowQueryKey: merged.allowQueryKey !== false,
    tunnelMode: normalizeTunnelMode(merged.tunnelMode),
    tunnelName: normalizeTunnelName(merged.tunnelName ?? ''),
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
    await rename(tempPath, filePath)
  } catch (error) {
    await unlink(tempPath).catch(() => {})
    throw error
  }
}

function readJsonOrNull(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

export function openPcMcpStore(dataDir = defaultDataDir()) {
  mkdirSync(dataDir, { recursive: true })
  const settingsPath = join(dataDir, 'settings.json')
  const authPath = join(dataDir, 'oauth.json')

  let settings = validateSettings(DEFAULT_SETTINGS, DEFAULT_SETTINGS)
  const loadedSettings = readJsonOrNull(settingsPath)
  if (loadedSettings && typeof loadedSettings === 'object') {
    try {
      settings = validateSettings(loadedSettings, settings)
    } catch {
      // Keep safe defaults if disk file was corrupted.
    }
  }

  const loadedAuth = readJsonOrNull(authPath)
  let clients = Array.isArray(loadedAuth?.clients)
    ? loadedAuth.clients.filter(c => c && typeof c.clientId === 'string' && Array.isArray(c.redirectUris))
    : []
  let tokens = Array.isArray(loadedAuth?.tokens)
    ? loadedAuth.tokens.filter(t => t && typeof t.accessHash === 'string' && typeof t.clientId === 'string')
    : []

  const authCodes = new Map()
  const csrfTokens = new Map()
  const auditLog = []
  let failedKeyWindow = { count: 0, resetAt: 0 }
  let writeQueue = Promise.resolve()

  function enqueue(fn) {
    const next = writeQueue.then(fn)
    writeQueue = next.catch(() => {})
    return next
  }

  function pruneTokens(now = Date.now()) {
    tokens = tokens.filter(t => (t.refreshExpiresAt ?? t.accessExpiresAt ?? 0) > now)
  }

  function persistSettings() {
    return enqueue(() => atomicWriteJson(settingsPath, settings))
  }

  function persistAuth() {
    pruneTokens()
    return enqueue(() => atomicWriteJson(authPath, { version: 1, clients, tokens }))
  }

  // Ensure initial generated accessKey is persisted on first run.
  if (!loadedSettings?.accessKey) {
    void persistSettings()
  }

  function verifyFixedAccessKey(candidate, { caseInsensitive = false } = {}) {
    const now = Date.now()
    if (failedKeyWindow.resetAt <= now) {
      failedKeyWindow = { count: 0, resetAt: now + 60_000 }
    }
    if (failedKeyWindow.count >= MAX_AUTH_ATTEMPTS) {
      return { ok: false, error: '尝试次数过多，请 1 分钟后再试。' }
    }
    const expected = normalizeKeyForCompare(settings.accessKey)
    const input = normalizeKeyForCompare(candidate)
    if (!expected || !input) return { ok: false, error: '请输入连接密码。' }
    const matched = caseInsensitive
      ? safeEqual(expected.toUpperCase(), input.toUpperCase())
      : safeEqual(expected, input)
    if (!matched) {
      // Also allow omitting dashes when typing a generated PC-XXXX-XXXX code on mobile!
      const strip = s => s.replace(/-/g, '').toUpperCase()
      if (caseInsensitive && expected.startsWith('PC-') && safeEqual(strip(expected), strip(input))) {
        failedKeyWindow.count = 0
        return { ok: true }
      }
      failedKeyWindow.count += 1
      return { ok: false, error: '连接密码不正确。' }
    }
    failedKeyWindow.count = 0
    return { ok: true }
  }

  function createCsrfToken() {
    const now = Date.now()
    for (const [k, exp] of csrfTokens) {
      if (exp <= now) csrfTokens.delete(k)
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

  function registerClient({ clientName, redirectUris, tokenEndpointAuthMethod }) {
    const clientId = `pcmcp_${randomBytes(12).toString('hex')}`
    const clientSecret = tokenEndpointAuthMethod === 'none' ? '' : randomBytes(24).toString('base64url')
    const record = {
      clientId,
      clientName: String(clientName || 'Remote MCP Client').slice(0, 120),
      redirectUris,
      secretHash: clientSecret ? sha256Hex(clientSecret) : '',
      tokenEndpointAuthMethod: tokenEndpointAuthMethod || (clientSecret ? 'client_secret_post' : 'none'),
      createdAt: Date.now(),
    }
    clients.push(record)
    if (clients.length > MAX_CLIENTS) {
      clients = clients.slice(-MAX_CLIENTS)
    }
    void persistAuth()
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
        createdAt: Date.now(),
      }
      clients.push(auto)
      if (clients.length > MAX_CLIENTS) clients = clients.slice(-MAX_CLIENTS)
      void persistAuth()
      return auto
    }
    return null
  }

  function issueAuthCode({ clientId, redirectUri, codeChallenge, scope, resource }) {
    const now = Date.now()
    for (const [k, v] of authCodes) {
      if (v.expiresAt <= now) authCodes.delete(k)
    }
    const code = randomBytes(24).toString('base64url')
    authCodes.set(code, {
      clientId,
      redirectUri,
      codeChallenge,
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

  async function rotateRefreshToken({ refreshToken, clientId }) {
    if (typeof refreshToken !== 'string' || !refreshToken) return null
    const now = Date.now()
    const hash = sha256Hex(refreshToken)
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
    return issueTokenPair({
      clientId: current.clientId,
      clientName: current.clientName,
      scope: current.scope,
    })
  }

  function verifyRequestCredential({ bearer = '', queryKey = '' } = {}) {
    // 1. Direct Access Key via Authorization: Bearer <accessKey>
    if (bearer && safeEqual(bearer, settings.accessKey)) {
      return { clientId: 'direct-key', clientName: 'Direct Access Key', scope: MCP_SCOPE }
    }
    // 2. OAuth 2.1 issued access token
    if (bearer) {
      const now = Date.now()
      const hash = sha256Hex(bearer)
      const found = tokens.find(t => safeEqual(t.accessHash, hash))
      if (found && (found.accessExpiresAt ?? 0) > now) {
        found.lastUsedAt = now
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
      return { clientId: 'url-key', clientName: 'URL Key Client', scope: MCP_SCOPE }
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
    await persistAuth()
  }

  async function regenerateAccessKey() {
    settings = { ...settings, accessKey: generateRandomAccessKey() }
    await persistSettings()
    return settings.accessKey
  }

  async function updateSettings(patch) {
    const next = validateSettings(patch, settings)
    settings = next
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
    createCsrfToken,
    consumeCsrfToken,
    registerClient,
    findClient,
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
