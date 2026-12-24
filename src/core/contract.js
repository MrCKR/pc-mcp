import { hostname } from 'node:os'

export const APP_VERSION = '0.1.2'
export const DEFAULT_PORT = 17880
export const DEFAULT_ENDPOINT_PATH = '/mcp'
export const DEFAULT_INSTANCE_NAME = hostname() || '我的电脑'
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05'])
export const PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]
export const MCP_SCOPE = 'mcp:tools'
export const MAX_AUDIT_ENTRIES = 60
export const MAX_REQUEST_BYTES = 64 * 1024 * 1024
export const AUTH_CODE_TTL_MS = 5 * 60 * 1000
export const ACCESS_TOKEN_TTL_SEC = 90 * 24 * 60 * 60
export const REFRESH_TOKEN_TTL_SEC = 365 * 24 * 60 * 60
export const TUNNEL_MODES = Object.freeze(['quick', 'named', 'ngrok', 'tailscale', 'none'])

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  instanceName: DEFAULT_INSTANCE_NAME,
  endpointPath: DEFAULT_ENDPOINT_PATH,
  customInstructions: '',
  port: DEFAULT_PORT,
  bindHost: '127.0.0.1',
  publicUrl: '',
  customPublicUrl: '',
  accessKey: '',
  allowQueryKey: true,
  tunnelMode: 'none',
  tunnelName: '',
  tunnelToken: '',
  tunnelBin: 'cloudflared',
  ngrokAuthToken: '',
  ngrokDomain: '',
  autoStart: false,
  defaultShellWaitMs: 25000,
  externalMcps: Object.freeze([]),
})

export function normalizeInstanceName(value) {
  if (typeof value !== 'string') return DEFAULT_INSTANCE_NAME
  const trimmed = value.trim()
  if (!trimmed) return DEFAULT_INSTANCE_NAME
  if (trimmed.includes('\0') || trimmed.length > 64) {
    throw new Error('机器名称不能超过 64 个字符。')
  }
  return trimmed
}

export function normalizeEndpointPath(value) {
  if (typeof value !== 'string' || !value.trim()) return DEFAULT_ENDPOINT_PATH
  const raw = value.trim().replaceAll('\\', '/').replace(/\/+/g, '/').replace(/\/+$/, '')
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`
  if (withSlash === '/' || withSlash.length > 96 || !/^\/[a-zA-Z0-9._~/-]+$/.test(withSlash) || withSlash.includes('..')) {
    throw new Error('路径后缀只能包含字母、数字、点、下划线、连字符和斜杠，例如 /mcp 或 /office。')
  }
  const lower = withSlash.toLowerCase()
  if (lower === '/health' || lower.startsWith('/oauth') || lower.startsWith('/.well-known') || lower.startsWith('/__admin')) {
    throw new Error('路径后缀不能使用保留路径（/health、/oauth、/.well-known、/__admin）。')
  }
  return withSlash
}

export function normalizeCustomInstructions(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed.includes('\0') || trimmed.length > 1000) {
    throw new Error('自定义提示不能超过 1000 个字符。')
  }
  return trimmed
}

export function normalizePublicUrl(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('公网基础地址格式无效，请填写完整的 https:// 域名。')
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) {
    throw new Error('公网地址必须使用 https://（仅本机调试允许 http://localhost）。')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('公网基础地址不能包含认证信息、查询参数或锚点。')
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '')
}

export function normalizeTunnelMode(value) {
  if (typeof value === 'string' && TUNNEL_MODES.includes(value)) return value
  return 'none'
}

export function normalizeHostname(value) {
  if (typeof value !== 'string') throw new Error('请填写要绑定的完整子域名，例如 pc.example.com。')
  let host = value.trim()
  if (/^https?:\/\//i.test(host)) {
    try { host = new URL(host).hostname } catch { throw new Error('域名格式无效。') }
  }
  host = host.replace(/\/.*$/, '').replace(/\.$/, '').toLowerCase()
  if (!host || host.length > 253 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)) {
    throw new Error('域名格式无效，请填写完整子域名（如 pc.example.com）。')
  }
  return host
}

export function normalizeNgrokDomain(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  return normalizeHostname(value)
}

export function normalizeNgrokAuthToken(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.length > 256 || /\s|\0/.test(trimmed)) {
    throw new Error('ngrok Authtoken 格式无效。')
  }
  return trimmed
}

export function normalizeTunnelToken(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.length > 2048 || /\s|\0/.test(trimmed)) {
    throw new Error('Cloudflare Tunnel Token 格式无效。')
  }
  return trimmed
}

export function validatePort(value) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('端口号必须在 1024 到 65535 之间。')
  }
  return port
}

export function normalizeAccessKey(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (trimmed.length < 4 || trimmed.length > 128 || /\s|\0/.test(trimmed)) {
    throw new Error('连接密码长度需在 4–128 位之间，且不能包含空白字符。')
  }
  return trimmed
}

export function normalizeExternalMcps(list) {
  if (!Array.isArray(list)) return []
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const id = String(item.id || item.name || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_')
    const command = String(item.command || '').trim()
    if (!id || !command || seen.has(id)) continue
    seen.add(id)
    const args = Array.isArray(item.args)
      ? item.args.map(a => String(a)).filter(Boolean)
      : []
    const env = item.env && typeof item.env === 'object' && !Array.isArray(item.env)
      ? Object.fromEntries(Object.entries(item.env).map(([k, v]) => [String(k), String(v)]))
      : {}
    out.push({
      id,
      command,
      args,
      env,
      enabled: item.enabled !== false,
      prefix: item.prefix !== false,
    })
    if (out.length >= 32) break
  }
  return out
}
