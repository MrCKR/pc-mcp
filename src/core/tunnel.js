import { execFile, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { normalizeHostname } from './contract.js'
import { defaultDataDir } from './store.js'

const execFileAsync = promisify(execFile)
// Exclude https://api.trycloudflare.com (printed in cloudflared error logs when Quick Tunnel allocation fails!)
const QUICK_URL_RE = /https:\/\/(?!api\.trycloudflare\.com\b)[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com/i
const NGROK_URL_RE = /https:\/\/[a-z0-9.-]+\.ngrok(?:-free)?\.(?:app|dev|io|pizza)/i
const LOGIN_URL_RE = /https:\/\/dash\.cloudflare\.com\/argotunnel[^\s"'<>]+/i
const TAILSCALE_LOGIN_RE = /https:\/\/login\.tailscale\.com\/[^\s"'<>]+/i
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

const RECONNECT_DELAYS_MS = [2000, 5000, 12000, 25000]

function isValidBinaryFile(filePath, minBytes = 1_000_000) {
  if (!filePath || !existsSync(filePath)) return false
  try {
    const st = statSync(filePath)
    return st.isFile() && st.size >= minBytes
  } catch {
    return false
  }
}

export function certPemPath() {
  return join(homedir(), '.cloudflared', 'cert.pem')
}

function hasValidCertPem() {
  const p = certPemPath()
  if (!existsSync(p)) return false
  try {
    const st = statSync(p)
    return st.isFile() && st.size > 64
  } catch {
    return false
  }
}

export function ensureIsolatedCloudflaredConfig(dataDir = defaultDataDir()) {
  mkdirSync(dataDir, { recursive: true })
  const cfgPath = join(dataDir, 'cf-isolated.yml')
  // Prevents cloudflared from reading ~/.cloudflared/config.yml ingress rules (which cause 404 hijacks!).
  writeFileSync(cfgPath, '# PC-MCP isolated cloudflared config\n{}\n', 'utf8')
  return cfgPath
}

export function detectCloudflared(
  configured = 'cloudflared',
  dataDir = defaultDataDir(),
  { allowSystemLookup = true, minManagedBytes = 20 * 1024 * 1024 } = {},
) {
  const candidate = (configured || 'cloudflared').trim()
  if (candidate !== 'cloudflared' && isValidBinaryFile(candidate, 500_000)) {
    return { installed: true, path: candidate }
  }
  const managedBin = join(dataDir, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')
  if (isValidBinaryFile(managedBin, minManagedBytes)) {
    return { installed: true, path: managedBin }
  }
  // Self-heal any truncated partial download (< 20 MB; real cloudflared is ~38-56 MB) left by interrupted runs
  if (existsSync(managedBin)) {
    try {
      const st = statSync(managedBin)
      if (st.isFile() && st.size < minManagedBytes) unlinkSync(managedBin)
    } catch {}
  }
  if (!allowSystemLookup) {
    return { installed: false, path: candidate }
  }

  if (process.platform === 'win32') {
    const common = [
      join(process.env.ProgramFiles || 'C:\\Program Files', 'cloudflared', 'cloudflared.exe'),
      join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'cloudflared', 'cloudflared.exe'),
      join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
    ]
    for (const file of common) {
      if (file && isValidBinaryFile(file, 500_000)) return { installed: true, path: file }
    }
  } else {
    for (const file of ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', '/usr/bin/cloudflared']) {
      if (isValidBinaryFile(file, 500_000)) return { installed: true, path: file }
    }
  }

  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['cloudflared'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 3000,
  })
  if (probe.status === 0 && probe.stdout) {
    const first = probe.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (first && isValidBinaryFile(first, 100_000)) return { installed: true, path: first }
  }
  return { installed: false, path: candidate }
}

export function detectNgrok(dataDir = defaultDataDir()) {
  const managedBin = join(dataDir, 'bin', process.platform === 'win32' ? 'ngrok.exe' : 'ngrok')
  if (isValidBinaryFile(managedBin, 1_000_000)) return { installed: true, path: managedBin }
  if (existsSync(managedBin)) {
    try {
      const st = statSync(managedBin)
      if (st.isFile() && st.size < 500_000) unlinkSync(managedBin)
    } catch {}
  }

  if (process.platform === 'win32') {
    const wingetBin = join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ngrok.exe')
    if (wingetBin && existsSync(wingetBin)) return { installed: true, path: wingetBin }
  } else {
    for (const file of ['/opt/homebrew/bin/ngrok', '/usr/local/bin/ngrok', '/usr/bin/ngrok']) {
      if (isValidBinaryFile(file, 500_000)) return { installed: true, path: file }
    }
  }

  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['ngrok'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 3000,
  })
  if (probe.status === 0 && probe.stdout) {
    const first = probe.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (first) return { installed: true, path: first }
  }
  return { installed: false, path: 'ngrok' }
}

export function detectTailscale() {
  if (process.platform === 'win32') {
    const common = [
      join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
      join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Tailscale', 'tailscale.exe'),
    ]
    for (const file of common) {
      if (existsSync(file)) return { installed: true, path: file }
    }
  } else {
    for (const file of ['/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']) {
      if (existsSync(file)) return { installed: true, path: file }
    }
  }
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['tailscale'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 3000,
  })
  if (probe.status === 0 && probe.stdout) {
    const first = probe.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (first) return { installed: true, path: first }
  }
  return { installed: false, path: 'tailscale' }
}

export function inspectTailscaleStatus() {
  const bin = detectTailscale()
  if (!bin.installed) return { installed: false, running: false, dnsName: '', url: '' }
  const probe = spawnSync(bin.path, ['status', '--json'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 4000,
  })
  if (probe.status !== 0 || !probe.stdout) {
    return { installed: true, path: bin.path, running: false, dnsName: '', url: '' }
  }
  try {
    const data = JSON.parse(probe.stdout)
    const dnsName = String(data?.Self?.DNSName || '').replace(/\.$/, '')
    const running = data?.BackendState === 'Running' && Boolean(dnsName)
    return {
      installed: true,
      path: bin.path,
      running,
      backendState: String(data?.BackendState || ''),
      dnsName,
      url: dnsName ? `https://${dnsName}` : '',
    }
  } catch {
    return { installed: true, path: bin.path, running: false, dnsName: '', url: '' }
  }
}

export function buildTunnelArgs(settings, isolatedConfigPath) {
  const mode = settings.tunnelMode || 'none'
  const cfgArgs = isolatedConfigPath ? ['--config', isolatedConfigPath] : []
  // Force IPv4 edge + TCP HTTP/2 transport so domestic ISPs blocking UDP 7844 QUIC or broken IPv6 AAAA routes connect reliably!
  const netArgs = ['--no-autoupdate', '--edge-ip-version', '4', '--protocol', 'http2']
  if (mode === 'quick') {
    return ['tunnel', ...cfgArgs, ...netArgs, '--url', `http://127.0.0.1:${settings.port}`]
  }
  const args = ['tunnel', ...cfgArgs, ...netArgs]
  const rawName = String(settings.tunnelName || '').trim()
  const looksLikeJwtToken = rawName.length > 64 && !rawName.includes('-') && /^[A-Za-z0-9+/=._]+$/.test(rawName)
  if (settings.tunnelToken || looksLikeJwtToken) {
    args.push('run', '--url', `http://127.0.0.1:${settings.port}`)
    return args
  }
  const credFile = join(homedir(), '.cloudflared', `${rawName}.json`)
  if (rawName && existsSync(credFile)) {
    args.push('--credentials-file', credFile)
  }
  args.push('run', '--url', `http://127.0.0.1:${settings.port}`, rawName)
  return args
}

function testTcpReachable(host, port, timeoutMs = 220) {
  return new Promise(resolveOk => {
    let done = false
    const finish = ok => {
      if (done) return
      done = true
      try { sock.destroy() } catch {}
      resolveOk(ok)
    }
    const sock = createConnection({ host, port })
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => finish(true))
    sock.once('timeout', () => finish(false))
    sock.once('error', () => finish(false))
  })
}

async function detectActiveSystemProxy() {
  const envProxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy || ''
  if (envProxy) return envProxy.trim()
  if (process.platform !== 'win32') return ''
  try {
    const { stdout } = await execFileAsync('reg', [
      'query',
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    ], { windowsHide: true, timeout: 2500 })
    const out = String(stdout || '')
    if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out)) return ''
    const srvMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)
    if (!srvMatch) return ''
    let raw = srvMatch[1].trim()
    if (!raw) return ''
    if (raw.includes('=')) {
      const pairs = Object.fromEntries(
        raw.split(';').map(s => s.trim()).filter(Boolean).map(s => {
          const eq = s.indexOf('=')
          return eq > 0 ? [s.slice(0, eq).toLowerCase(), s.slice(eq + 1)] : ['', '']
        }),
      )
      raw = pairs.https || pairs.http || ''
    }
    if (!raw) return ''
    const normalized = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`
    const parsed = new URL(normalized)
    const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
    if (!parsed.hostname || !port) return ''
    const alive = await testTcpReachable(parsed.hostname, port, 240)
    return alive ? normalized : ''
  } catch {
    return ''
  }
}

function cleanCloudflaredLogLine(line) {
  return String(line || '')
    .replace(/^\d{4}-\d{2}-\d{2}T\S+\s+(?:ERR|FTL|WRN|INF)\s+/i, '')
    .trim()
}

export function deriveTunnelNameFromHostname(hostname) {
  const slug = String(hostname || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 46)
  return `pcmcp-${slug || 'host'}`
}

async function atomicRenameWithRetry(src, dest) {
  let lastErr = null
  for (let i = 0; i < 6; i++) {
    try {
      await rename(src, dest)
      return
    } catch (err) {
      lastErr = err
      if (err && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code) && i < 5) {
        await new Promise(r => setTimeout(r, 120 * (i + 1)))
        continue
      }
      throw err
    }
  }
  if (lastErr) throw lastErr
}

function buildCloudflaredCandidateUrls(officialUrl) {
  return [
    officialUrl,
    `https://gh-proxy.com/${officialUrl}`,
    `https://gh-proxy.org/${officialUrl}`,
    `https://hk.gh-proxy.org/${officialUrl}`,
  ]
}

async function verifyDownloadedCloudflared(partPath, sourceUrl) {
  const fh = await open(partPath, 'r')
  const head = Buffer.alloc(4)
  try {
    await fh.read(head, 0, 4, 0)
  } finally {
    await fh.close()
  }

  if (process.platform === 'win32') {
    if (head[0] !== 0x4D || head[1] !== 0x5A) {
      throw new Error('下载的文件不是有效 Windows 可执行程序（可能被网络网关拦截）。')
    }
    const isMirror = !/^https:\/\/github\.com\//i.test(sourceUrl)
    if (isMirror) {
      // Cryptographically verify Cloudflare, Inc. Microsoft Authenticode signature on mirror downloads!
      const { stdout } = await execFileAsync('powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        `$s = Get-AuthenticodeSignature -LiteralPath '${partPath.replaceAll("'", "''")}'; if ($s.Status -eq 'Valid' -and $s.SignerCertificate.Subject -match 'Cloudflare') { 'VALID_CF' } else { "INVALID:$($s.Status)" }`,
      ], { windowsHide: true, timeout: 30000 })
      if (!String(stdout || '').includes('VALID_CF')) {
        throw new Error(`镜像文件数字签名校验未通过 (${String(stdout || '').trim()})`)
      }
    }
  } else {
    await chmod(partPath, 0o755)
    if (process.platform === 'linux' && (head[0] !== 0x7F || head[1] !== 0x45 || head[2] !== 0x4C || head[3] !== 0x46)) {
      throw new Error('下载的文件不是有效 Linux ELF 可执行程序。')
    }
  }

  const { stdout, stderr } = await execFileAsync(partPath, ['--version'], {
    windowsHide: true,
    timeout: 10000,
  })
  if (!/cloudflared\s+version/i.test(`${stdout}\n${stderr}`)) {
    throw new Error('cloudflared 版本自检未通过。')
  }
}

async function downloadFileWithWatchdog({
  urls,
  destPath,
  minBytes = 1_000_000,
  fetchImpl = fetch,
  onProgress,
  verifyPart,
}) {
  await mkdir(dirname(destPath), { recursive: true })
  const errors = []

  for (let idx = 0; idx < urls.length; idx++) {
    const url = urls[idx]
    const hasMoreMirrors = idx < urls.length - 1
    const partExt = process.platform === 'win32' && destPath.toLowerCase().endsWith('.exe') ? '.part.exe' : '.part'
    const partPath = `${destPath}.${process.pid}.${randomBytes(4).toString('hex')}${partExt}`
    const ac = new AbortController()
    let connectTimer = null
    let stallTimer = null
    let fileStream = null

    const clearTimers = () => {
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null }
      if (stallTimer) { clearTimeout(stallTimer); stallTimer = null }
    }

    const armStallWatchdog = () => {
      if (stallTimer) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        ac.abort(new Error('下载流响应停滞超时'))
      }, hasMoreMirrors ? 9_000 : 16_000)
    }

    try {
      onProgress?.(0)
      connectTimer = setTimeout(() => {
        ac.abort(new Error('连接下载源超时'))
      }, hasMoreMirrors ? 6_500 : 15_000)

      const res = await fetchImpl(url, {
        signal: ac.signal,
        redirect: 'follow',
      })
      clearTimeout(connectTimer)
      connectTimer = null

      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`)
      }

      const totalBytes = Number(res.headers?.get?.('content-length') || 0)
      let receivedBytes = 0
      let lastProgressEmit = 0
      const startedAt = Date.now()

      fileStream = createWriteStream(partPath)
      const streamErrPromise = new Promise((_, rej) => fileStream.once('error', rej))

      armStallWatchdog()
      const reader = res.body.getReader()
      while (true) {
        const { done, value } = await Promise.race([reader.read(), streamErrPromise])
        if (done) break
        armStallWatchdog()
        if (value && value.byteLength > 0) {
          receivedBytes += value.byteLength
          const canContinue = fileStream.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
          if (!canContinue) {
            await Promise.race([new Promise(r => fileStream.once('drain', r)), streamErrPromise])
          }

          // If direct GitHub is severely throttled (< 40 KB/s after 5s) and fast mirrors exist, switch immediately!
          const elapsedSec = (Date.now() - startedAt) / 1000
          if (hasMoreMirrors && elapsedSec >= 5 && (receivedBytes / elapsedSec) < 40 * 1024) {
            throw new Error('直连下载速度过慢，自动切换加速源')
          }

          const now = Date.now()
          if (now - lastProgressEmit >= 200) {
            lastProgressEmit = now
            const pct = totalBytes > 0
              ? Math.min(99, Math.max(1, Math.round((receivedBytes / totalBytes) * 100)))
              : Math.min(95, Math.round(receivedBytes / (600 * 1024)))
            onProgress?.(pct)
          }
        }
      }

      clearTimers()
      await new Promise((resClose, rejClose) => {
        fileStream.end(err => (err ? rejClose(err) : resClose()))
      })
      fileStream = null

      const st = await stat(partPath)
      if (st.size < minBytes) {
        throw new Error(`文件体积异常 (${st.size} bytes)`)
      }

      if (verifyPart) {
        await verifyPart(partPath, url)
      }

      await atomicRenameWithRetry(partPath, destPath)
      onProgress?.(100)
      return { path: destPath, url, size: st.size }
    } catch (err) {
      clearTimers()
      try { ac.abort() } catch {}
      if (fileStream) {
        try { fileStream.destroy() } catch {}
      }
      await rm(partPath, { force: true }).catch(() => {})
      const reason = ac.signal.aborted && ac.signal.reason instanceof Error
        ? ac.signal.reason.message
        : (err instanceof Error ? err.message : String(err))
      errors.push(reason)
    }
  }

  throw new Error(errors[errors.length - 1] || '所有下载源均连接失败')
}

function killChildProcess(proc) {
  if (!proc) return Promise.resolve()
  return new Promise(resolveDone => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      resolveDone()
      return
    }
    const timer = setTimeout(() => {
      if (process.platform === 'win32' && proc.pid) {
        const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        killer.once('close', () => resolveDone())
        killer.once('error', () => resolveDone())
      } else {
        try { proc.kill('SIGKILL') } catch {}
        resolveDone()
      }
    }, 1200)
    timer.unref?.()
    proc.once('exit', () => {
      clearTimeout(timer)
      resolveDone()
    })
    try { proc.kill() } catch {
      clearTimeout(timer)
      resolveDone()
    }
  })
}

export function createTunnelManager({
  dataDir = defaultDataDir(),
  fetchImpl = fetch,
  verifyCloudflaredPart = verifyDownloadedCloudflared,
  minCloudflaredBytes = 20 * 1024 * 1024,
  allowSystemLookup = true,
  onUpdate,
} = {}) {
  const tsFlagPath = join(dataDir, 'tailscale-funnel.flag')
  let child = null
  let loginChild = null
  let loginTimeoutTimer = null
  let reconnectTimer = null
  let reconnectAttempt = 0
  let lastSyncedSettings = null
  let status = 'stopped'
  let lastError = ''
  let dynamicUrl = ''
  let activeKey = ''
  let activeMode = 'none'
  let tailscaleFunnelActive = existsSync(tsFlagPath)
  let configuredBin = 'cloudflared'
  let loginState = 'idle'
  let loginUrl = ''
  let loginError = ''
  let installing = false
  let installProgress = 0
  let installingNgrok = false
  let ngrokInstallProgress = 0
  let disposed = false

  // Cached environment probe state so snapshot() NEVER blocks the main thread with spawnSync!
  let cachedCfInfo = { installed: false, path: 'cloudflared', checkedAt: 0 }
  let cachedNgrokInfo = { installed: false, path: 'ngrok', checkedAt: 0 }
  let cachedTsInfo = { installed: false, running: false, dnsName: '', url: '', checkedAt: 0 }
  let envProbeInFlight = null

  let skipSystemProxyNext = false

  // Fast initial filesystem-only check (no spawnSync!)
  const initManagedCf = join(dataDir, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')
  if (isValidBinaryFile(initManagedCf, minCloudflaredBytes)) {
    cachedCfInfo = { installed: true, path: initManagedCf, checkedAt: Date.now() }
  }
  const initManagedNgrok = join(dataDir, 'bin', process.platform === 'win32' ? 'ngrok.exe' : 'ngrok')
  if (isValidBinaryFile(initManagedNgrok, 1_000_000)) {
    cachedNgrokInfo = { installed: true, path: initManagedNgrok, checkedAt: Date.now() }
  }

  function emit() {
    if (disposed) return
    try { onUpdate?.() } catch {}
  }

  async function probeBinAsync(name) {
    try {
      const cmd = process.platform === 'win32' ? 'where.exe' : 'which'
      const { stdout } = await execFileAsync(cmd, [name], { windowsHide: true, timeout: 3000 })
      const first = String(stdout || '').trim().split(/\r?\n/)[0]?.trim()
      return first || ''
    } catch {
      return ''
    }
  }

  async function refreshEnvironmentAsync({ force = false } = {}) {
    if (disposed) return
    const now = Date.now()
    if (!force && envProbeInFlight) return envProbeInFlight
    if (!force && now - cachedCfInfo.checkedAt < 20_000 && now - cachedTsInfo.checkedAt < 15_000) {
      return
    }

    envProbeInFlight = (async () => {
      try {
        // 1. cloudflared
        let cf = { installed: false, path: configuredBin || 'cloudflared' }
        const cand = (configuredBin || 'cloudflared').trim()
        const managedCf = join(dataDir, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')
        if (cand !== 'cloudflared' && isValidBinaryFile(cand, 500_000)) {
          cf = { installed: true, path: cand }
        } else if (isValidBinaryFile(managedCf, minCloudflaredBytes)) {
          cf = { installed: true, path: managedCf }
        } else {
          if (existsSync(managedCf)) {
            try {
              const st = statSync(managedCf)
              if (st.isFile() && st.size < minCloudflaredBytes) unlinkSync(managedCf)
            } catch {}
          }
          if (allowSystemLookup) {
            const commonCf = process.platform === 'win32'
              ? [
                  join(process.env.ProgramFiles || 'C:\\Program Files', 'cloudflared', 'cloudflared.exe'),
                  join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'cloudflared', 'cloudflared.exe'),
                  join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
                ]
              : ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', '/usr/bin/cloudflared']
            const hit = commonCf.find(f => f && isValidBinaryFile(f, 500_000))
            if (hit) {
              cf = { installed: true, path: hit }
            } else {
              const viaPath = await probeBinAsync('cloudflared')
              if (viaPath && isValidBinaryFile(viaPath, 100_000)) cf = { installed: true, path: viaPath }
            }
          }
        }

        // 2. ngrok
        let ng = { installed: false, path: 'ngrok' }
        const managedNg = join(dataDir, 'bin', process.platform === 'win32' ? 'ngrok.exe' : 'ngrok')
        if (isValidBinaryFile(managedNg, 1_000_000)) {
          ng = { installed: true, path: managedNg }
        } else {
          const commonNg = process.platform === 'win32'
            ? [join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ngrok.exe')]
            : ['/opt/homebrew/bin/ngrok', '/usr/local/bin/ngrok', '/usr/bin/ngrok']
          const hit = commonNg.find(f => f && existsSync(f))
          if (hit) {
            ng = { installed: true, path: hit }
          } else {
            const viaPath = await probeBinAsync('ngrok')
            if (viaPath) ng = { installed: true, path: viaPath }
          }
        }

        // 3. tailscale
        let tsBin = ''
        const commonTs = process.platform === 'win32'
          ? [
              join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'),
              join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Tailscale', 'tailscale.exe'),
            ]
          : ['/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale']
        tsBin = commonTs.find(f => existsSync(f)) || (await probeBinAsync('tailscale'))

        let ts = { installed: false, running: false, dnsName: '', url: '' }
        if (tsBin) {
          ts = { installed: true, path: tsBin, running: false, dnsName: '', url: '' }
          try {
            const { stdout } = await execFileAsync(tsBin, ['status', '--json'], { windowsHide: true, timeout: 3500 })
            const parsed = JSON.parse(stdout || '{}')
            const dnsName = String(parsed?.Self?.DNSName || '').replace(/\.$/, '')
            const running = parsed?.BackendState === 'Running' && Boolean(dnsName)
            ts = {
              installed: true,
              path: tsBin,
              running,
              backendState: String(parsed?.BackendState || ''),
              dnsName,
              url: dnsName ? `https://${dnsName}` : '',
            }
          } catch {}
        }

        const changed = cf.installed !== cachedCfInfo.installed
          || cf.path !== cachedCfInfo.path
          || ng.installed !== cachedNgrokInfo.installed
          || ts.installed !== cachedTsInfo.installed
          || ts.running !== cachedTsInfo.running
          || ts.url !== cachedTsInfo.url

        const tsNow = Date.now()
        cachedCfInfo = { ...cf, checkedAt: tsNow }
        cachedNgrokInfo = { ...ng, checkedAt: tsNow }
        cachedTsInfo = { ...ts, checkedAt: tsNow }

        if (changed) emit()
      } finally {
        envProbeInFlight = null
      }
    })()

    return envProbeInFlight
  }

  // Trigger initial non-blocking probe
  void refreshEnvironmentAsync({ force: true })

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  function scheduleAutoReconnect() {
    if (disposed || !lastSyncedSettings || !lastSyncedSettings.enabled) return
    if (activeMode === 'none') return
    clearReconnectTimer()
    const delay = RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)]
    reconnectAttempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (!disposed && lastSyncedSettings && lastSyncedSettings.enabled && activeMode !== 'none' && !child) {
        void sync(lastSyncedSettings, { forceRestart: true, isAutoRetry: true })
      }
    }, delay)
    reconnectTimer.unref?.()
  }

  function stopLogin() {
    if (loginTimeoutTimer) {
      clearTimeout(loginTimeoutTimer)
      loginTimeoutTimer = null
    }
    if (!loginChild) return
    const current = loginChild
    loginChild = null
    try { current.kill() } catch {}
  }

  async function turnOffTailscaleFunnelAsync() {
    if (!tailscaleFunnelActive && !existsSync(tsFlagPath)) return
    tailscaleFunnelActive = false
    await rm(tsFlagPath, { force: true }).catch(() => {})
    const tsPath = cachedTsInfo.installed ? cachedTsInfo.path : detectTailscale().path
    if (tsPath) {
      await execFileAsync(tsPath, ['funnel', 'reset'], { windowsHide: true, timeout: 5000 }).catch(async () => {
        await execFileAsync(tsPath, ['funnel', '--https=443', 'off'], { windowsHide: true, timeout: 5000 }).catch(() => {})
      })
    }
  }

  async function stop({ clearErr = true } = {}) {
    clearReconnectTimer()
    activeKey = ''
    dynamicUrl = ''
    if (clearErr) lastError = ''

    await turnOffTailscaleFunnelAsync()

    if (!child) {
      status = 'stopped'
      emit()
      return
    }
    const current = child
    child = null
    status = 'stopped'
    await killChildProcess(current)
    emit()
  }

  function dispose() {
    disposed = true
    clearReconnectTimer()
    stopLogin()
    activeKey = ''
    dynamicUrl = ''
    status = 'stopped'
    if (tailscaleFunnelActive || existsSync(tsFlagPath)) {
      tailscaleFunnelActive = false
      try { unlinkSync(tsFlagPath) } catch {}
      const tsPath = cachedTsInfo.installed ? cachedTsInfo.path : ''
      if (tsPath) {
        try {
          const p = spawn(tsPath, ['funnel', 'reset'], { windowsHide: true, stdio: 'ignore', detached: true })
          p.unref()
        } catch {}
      }
    }
    if (child) {
      const current = child
      child = null
      if (process.platform === 'win32' && current.pid) {
        try { spawnSync('taskkill', ['/PID', String(current.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }) } catch {}
      } else {
        try { current.kill('SIGKILL') } catch {}
      }
    }
  }

  async function startCloudflaredTunnel(settings, mode) {
    await refreshEnvironmentAsync({ force: !cachedCfInfo.installed })
    const binInfo = cachedCfInfo.installed
      ? cachedCfInfo
      : detectCloudflared(configuredBin, dataDir, { allowSystemLookup, minManagedBytes: minCloudflaredBytes })
    if (!binInfo.installed) {
      status = 'error'
      lastError = '未检测到 cloudflared，请点击「安装组件」或重新点「开启」自动下载。'
      emit()
      return
    }
    const isolatedCfg = ensureIsolatedCloudflaredConfig(dataDir)
    const args = buildTunnelArgs(settings, isolatedCfg)
    status = 'starting'
    lastError = ''
    dynamicUrl = ''
    emit()

    const rawName = String(settings.tunnelName || '').trim()
    const looksLikeJwtToken = rawName.length > 64 && !rawName.includes('-') && /^[A-Za-z0-9+/=._]+$/.test(rawName)
    const tokenValue = settings.tunnelToken || (looksLikeJwtToken ? rawName : '')

    // Skip 2026.12+ startup hard-fail prechecks and inherit active Windows System Proxy when listening!
    const childEnv = {
      ...process.env,
      TUNNEL_NO_PRECHECKS: 'true',
    }
    if (mode === 'named' && tokenValue) {
      childEnv.TUNNEL_TOKEN = tokenValue
    }

    let usedAutoProxy = false
    if (!skipSystemProxyNext) {
      const sysProxy = await detectActiveSystemProxy()
      if (sysProxy) {
        childEnv.HTTPS_PROXY = sysProxy
        childEnv.HTTP_PROXY = sysProxy
        childEnv.NO_PROXY = '127.0.0.1,localhost,::1'
        usedAutoProxy = true
      }
    } else {
      skipSystemProxyNext = false
      delete childEnv.HTTPS_PROXY
      delete childEnv.HTTP_PROXY
      delete childEnv.https_proxy
      delete childEnv.http_proxy
    }

    let proc
    try {
      proc = spawn(binInfo.path, args, {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (spawnErr) {
      const managedCf = join(dataDir, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')
      if (binInfo.path === managedCf && existsSync(managedCf)) {
        try { unlinkSync(managedCf) } catch {}
        cachedCfInfo = { installed: false, path: 'cloudflared', checkedAt: Date.now() }
      }
      status = 'error'
      lastError = `cloudflared 文件损坏或被系统拦截 (${spawnErr.code || spawnErr.message})，请重新点「开启」自动重下。`
      emit()
      return
    }
    child = proc
    let wasRunning = false
    let latestErrLine = ''
    let lastNonBannerLine = ''

    const handleLine = line => {
      const trimmed = line.trim()
      if (!trimmed) return
      if (child === proc && mode === 'quick' && !dynamicUrl) {
        const match = trimmed.match(QUICK_URL_RE)
        if (match) {
          dynamicUrl = match[0].replace(/\/+$/, '')
          status = 'running'
          wasRunning = true
          reconnectAttempt = 0
          lastError = ''
          emit()
        }
      }
      if (child === proc && /Registered tunnel connection|Connection .* registered/i.test(trimmed)) {
        if (mode === 'named' || dynamicUrl) {
          status = 'running'
          wasRunning = true
          reconnectAttempt = 0
          lastError = ''
          emit()
        }
      }
      if (/\b(?:ERR|FTL)\b|error[:=\s]|failed to|Incorrect Usage|Unable to|invalid|denied|timeout|refused/i.test(trimmed)) {
        if (!/Failed to dial a quic connection/i.test(trimmed)) {
          latestErrLine = cleanCloudflaredLogLine(trimmed).slice(0, 220)
          if (child === proc && status !== 'running') {
            lastError = latestErrLine
            emit()
          }
        }
      } else if (!/^\+---|\|\s*$|Thank you for trying|Requesting new quick Tunnel|will not automatically update|Starting metrics server|Generated Connector ID|Initial protocol|Settings: map\[|GOOS:/i.test(trimmed)) {
        lastNonBannerLine = cleanCloudflaredLogLine(trimmed).slice(0, 220)
      }
    }

    if (proc.stdout) createInterface({ input: proc.stdout, crlfDelay: Infinity }).on('line', handleLine)
    if (proc.stderr) createInterface({ input: proc.stderr, crlfDelay: Infinity }).on('line', handleLine)

    proc.on('error', err => {
      if (child !== proc) return
      child = null
      dynamicUrl = ''
      status = 'error'
      lastError = `启动 cloudflared 失败：${err.message}`
      emit()
    })
    // Use 'close' (not 'exit'!) so stdout/stderr readline finishes flushing fatal error lines BEFORE we read latestErrLine!
    proc.on('close', (code, sig) => {
      if (child !== proc) return
      child = null
      dynamicUrl = ''
      if (status !== 'stopped') {
        status = 'error'
        const detail = latestErrLine || lastNonBannerLine
        lastError = detail
          ? `穿透连接失败：${detail}`
          : (lastError || `cloudflared 已退出（code=${code ?? 'null'}, signal=${sig ?? 'null'}）`)
        emit()
        // If auto-detected Windows System Proxy failed before connecting, retry direct without proxy next!
        if (!wasRunning && usedAutoProxy) {
          skipSystemProxyNext = true
        }
        const fatalAuthErr = /Tunnel credentials file doesn't exist|Unauthorized|invalid tunnel token|Cannot determine default origin certificate/i.test(lastError)
        if (wasRunning || !fatalAuthErr) {
          scheduleAutoReconnect()
        }
      }
    })
  }

  async function startNgrokTunnel(settings) {
    await refreshEnvironmentAsync({ force: !cachedNgrokInfo.installed })
    const binInfo = cachedNgrokInfo.installed ? cachedNgrokInfo : detectNgrok(dataDir)
    if (!binInfo.installed) {
      status = 'error'
      lastError = '未检测到 ngrok，请点击「安装」或直接点「启用」自动下载。'
      emit()
      return
    }
    if (!settings.ngrokAuthToken) {
      status = 'error'
      lastError = '请先填写免费 ngrok Authtoken。'
      emit()
      return
    }

    mkdirSync(dataDir, { recursive: true })
    const ngrokCfg = join(dataDir, 'ngrok.yml')
    writeFileSync(ngrokCfg, `version: "2"\nauthtoken: ${JSON.stringify(settings.ngrokAuthToken)}\n`, { encoding: 'utf8', mode: 0o600 })

    const args = ['http', `http://127.0.0.1:${settings.port}`, '--config', ngrokCfg, '--log', 'stdout', '--log-format', 'json']
    if (settings.ngrokDomain) {
      args.push('--url', `https://${settings.ngrokDomain}`)
    }

    status = 'starting'
    lastError = ''
    dynamicUrl = ''
    emit()

    const childEnv = { ...process.env }
    const sysProxy = await detectActiveSystemProxy()
    if (sysProxy) {
      childEnv.HTTPS_PROXY = sysProxy
      childEnv.HTTP_PROXY = sysProxy
      childEnv.NO_PROXY = '127.0.0.1,localhost,::1'
    }

    const proc = spawn(binInfo.path, args, {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child = proc
    let wasRunning = false

    const handleLine = line => {
      if (child !== proc) return
      const trimmed = line.trim()
      if (!trimmed) return

      let parsedJson = false
      if (trimmed.startsWith('{')) {
        try {
          const obj = JSON.parse(trimmed)
          parsedJson = true
          const isFatalLevel = obj.lvl === 'eror' || obj.lvl === 'crit'
          if (isFatalLevel && obj.err && obj.err !== '<nil>') {
            lastError = String(obj.err).slice(0, 240)
            dynamicUrl = ''
            status = 'error'
            emit()
            return
          }
          if (!isFatalLevel && obj.url && String(obj.url).startsWith('https://')) {
            dynamicUrl = String(obj.url).replace(/\/+$/, '')
            status = 'running'
            wasRunning = true
            reconnectAttempt = 0
            lastError = ''
            emit()
          }
        } catch {}
      }

      if (!parsedJson) {
        if (/ERROR:|ERR_NGROK_\d+|unknown flag|authentication failed/i.test(trimmed)) {
          lastError = trimmed.slice(0, 240)
          emit()
        } else {
          const urlMatch = trimmed.match(NGROK_URL_RE)
          if (urlMatch) {
            dynamicUrl = urlMatch[0].replace(/\/+$/, '')
            status = 'running'
            wasRunning = true
            reconnectAttempt = 0
            lastError = ''
            emit()
          }
        }
      }
    }

    if (proc.stdout) createInterface({ input: proc.stdout, crlfDelay: Infinity }).on('line', handleLine)
    if (proc.stderr) createInterface({ input: proc.stderr, crlfDelay: Infinity }).on('line', handleLine)

    proc.on('error', err => {
      if (child !== proc) return
      child = null
      dynamicUrl = ''
      status = 'error'
      lastError = `启动 ngrok 失败：${err.message}`
      emit()
    })
    proc.on('exit', code => {
      if (child !== proc) return
      child = null
      dynamicUrl = ''
      if (status !== 'stopped') {
        status = 'error'
        lastError = lastError || `ngrok 已退出（code=${code ?? 'null'}）`
        emit()
        const fatalAuth = /ERR_NGROK_105|ERR_NGROK_106|ERR_NGROK_107|authentication failed/i.test(lastError)
        if (wasRunning && !fatalAuth) {
          scheduleAutoReconnect()
        }
      }
    })
  }

  async function startTailscaleFunnel(settings) {
    await refreshEnvironmentAsync({ force: true })
    const info = cachedTsInfo
    if (!info.installed) {
      status = 'error'
      lastError = '未安装 Tailscale 客户端，请先安装并登录 Tailscale。'
      emit()
      return
    }
    if (!info.running || !info.url) {
      status = 'error'
      lastError = 'Tailscale 尚未登录或未分配 MagicDNS 域名，请先打开 Tailscale 完成登录。'
      emit()
      return
    }

    status = 'starting'
    lastError = ''
    dynamicUrl = ''
    emit()

    const runTsFunnel = flagArgs => new Promise(resolveOut => {
      const proc = spawn(info.path, flagArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let combined = ''
      let settled = false
      const done = result => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveOut(result)
      }
      const timer = setTimeout(() => {
        try { proc.kill() } catch {}
        done({ ok: false, output: combined || '执行超时，请检查 Tailscale 控制台是否已开启 Funnel 权限。' })
      }, 12_000)

      const onChunk = chunk => {
        combined += String(chunk)
        const loginMatch = combined.match(TAILSCALE_LOGIN_RE)
        if (loginMatch) {
          try { proc.kill() } catch {}
          done({ ok: false, output: `请先在浏览器打开启用 Funnel：${loginMatch[0]}` })
        }
      }
      proc.stdout?.on('data', onChunk)
      proc.stderr?.on('data', onChunk)
      proc.on('error', err => done({ ok: false, output: err.message }))
      proc.on('close', code => done({ ok: code === 0, output: combined.trim() }))
    })

    let res = await runTsFunnel(['funnel', '--bg', '--yes', String(settings.port)])
    if (!res.ok && /unknown flag: --yes/i.test(res.output)) {
      res = await runTsFunnel(['funnel', '--bg', String(settings.port)])
    }

    if (!res.ok) {
      status = 'error'
      lastError = res.output
        ? `开启 Tailscale Funnel 失败：${res.output.slice(0, 220)}`
        : '开启 Tailscale Funnel 失败，请确认已在 Tailscale 控制台启用 HTTPS 与 Funnel。'
      emit()
      return
    }

    tailscaleFunnelActive = true
    try { writeFileSync(tsFlagPath, `${settings.port}\n`, 'utf8') } catch {}
    dynamicUrl = info.url
    status = 'running'
    lastError = ''
    emit()
  }

  let syncChain = Promise.resolve()

  function sync(settings, { forceRestart = false, isAutoRetry = false } = {}) {
    lastSyncedSettings = { ...settings }
    if (!isAutoRetry) reconnectAttempt = 0

    syncChain = syncChain.then(async () => {
      if (disposed) return
      configuredBin = settings.tunnelBin || 'cloudflared'
      if (!settings.enabled) {
        await stop({ clearErr: true })
        return
      }
      const mode = settings.tunnelMode || 'none'
      activeMode = mode

      if (mode === 'none' || (mode === 'named' && !settings.tunnelName && !settings.tunnelToken)) {
        await stop({ clearErr: true })
        return
      }

      const key = [
        mode,
        settings.port,
        mode === 'named' ? `${configuredBin}|${settings.tunnelName}|${settings.tunnelToken || ''}` : '',
        mode === 'quick' ? configuredBin : '',
        mode === 'ngrok' ? `${settings.ngrokAuthToken}|${settings.ngrokDomain}` : '',
      ].join('|')

      if (!forceRestart && activeKey === key && (child || tailscaleFunnelActive) && status !== 'error') {
        return
      }

      await stop({ clearErr: true })
      if (disposed) return
      activeKey = key

      try {
        if (mode === 'quick' || mode === 'named') {
          await startCloudflaredTunnel(settings, mode)
        } else if (mode === 'ngrok') {
          await startNgrokTunnel(settings)
        } else if (mode === 'tailscale') {
          await startTailscaleFunnel(settings)
        }
      } catch (error) {
        status = 'error'
        lastError = error instanceof Error ? error.message : String(error)
        emit()
      }
    }).catch(() => {})

    return syncChain
  }

  async function installCloudflared() {
    const existing = detectCloudflared(configuredBin, dataDir, { allowSystemLookup, minManagedBytes: minCloudflaredBytes })
    if (existing.installed) {
      cachedCfInfo = { ...existing, checkedAt: Date.now() }
      return existing
    }
    if (installing) throw new Error('正在安装 cloudflared，请稍候…')
    installing = true
    installProgress = 0
    lastError = ''
    emit()
    try {
      if (process.platform === 'win32') {
        const dest = join(dataDir, 'bin', 'cloudflared.exe')
        // Note: cloudflare/cloudflared publishes amd64 & 386 for Windows (Windows 11 ARM64 runs amd64 natively via emulation).
        const officialUrl = process.arch === 'ia32'
          ? 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-386.exe'
          : 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
        try {
          await downloadFileWithWatchdog({
            urls: buildCloudflaredCandidateUrls(officialUrl),
            destPath: dest,
            minBytes: minCloudflaredBytes,
            fetchImpl,
            onProgress: pct => {
              installProgress = pct
              emit()
            },
            verifyPart: verifyCloudflaredPart,
          })
          cachedCfInfo = { installed: true, path: dest, checkedAt: Date.now() }
          return { installed: true, path: dest }
        } catch (dlErr) {
          // Final fallback to winget if available on Windows
          try {
            await execFileAsync('winget.exe', [
              'install', '--id', 'Cloudflare.cloudflared', '-e',
              '--accept-source-agreements', '--accept-package-agreements', '--silent',
            ], { windowsHide: true, timeout: 120_000 })
            const afterWinget = detectCloudflared('cloudflared', dataDir)
            if (afterWinget.installed) {
              cachedCfInfo = { ...afterWinget, checkedAt: Date.now() }
              return afterWinget
            }
          } catch {}
          throw new Error(`下载 cloudflared 失败：${dlErr instanceof Error ? dlErr.message : String(dlErr)}`)
        }
      }

      if (process.platform === 'linux') {
        const dest = join(dataDir, 'bin', 'cloudflared')
        const archSuffix = process.arch === 'arm64' ? 'arm64' : (process.arch === 'arm' ? 'arm' : 'amd64')
        const officialUrl = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${archSuffix}`
        await downloadFileWithWatchdog({
          urls: buildCloudflaredCandidateUrls(officialUrl),
          destPath: dest,
          minBytes: minCloudflaredBytes,
          fetchImpl,
          onProgress: pct => {
            installProgress = pct
            emit()
          },
          verifyPart: verifyCloudflaredPart,
        })
        cachedCfInfo = { installed: true, path: dest, checkedAt: Date.now() }
        return { installed: true, path: dest }
      }

      await execFileAsync('brew', ['install', 'cloudflared'], { timeout: 180_000 })
      const after = detectCloudflared('cloudflared', dataDir)
      if (!after.installed) throw new Error('未检测到 cloudflared，请手动安装。')
      cachedCfInfo = { ...after, checkedAt: Date.now() }
      return after
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      throw err
    } finally {
      installing = false
      installProgress = 0
      emit()
    }
  }

  async function installNgrok() {
    const existing = detectNgrok(dataDir)
    if (existing.installed) {
      cachedNgrokInfo = { ...existing, checkedAt: Date.now() }
      return existing
    }
    if (installingNgrok) throw new Error('正在下载安装 ngrok，请稍候…')
    installingNgrok = true
    ngrokInstallProgress = 0
    lastError = ''
    emit()

    const binDir = join(dataDir, 'bin')
    const extractDir = join(binDir, `.ngrok-extract-${process.pid}-${randomBytes(3).toString('hex')}`)
    let tempArchive = ''

    try {
      await mkdir(extractDir, { recursive: true })
      if (process.platform === 'win32') {
        tempArchive = join(binDir, `ngrok-${process.pid}.tmp.zip`)
        const exePath = join(binDir, 'ngrok.exe')
        const downloadUrl = process.arch === 'arm64'
          ? 'https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-windows-arm64.zip'
          : 'https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-windows-amd64.zip'
        await downloadFileWithWatchdog({
          urls: [downloadUrl],
          destPath: tempArchive,
          minBytes: 2 * 1024 * 1024,
          fetchImpl,
          onProgress: pct => {
            ngrokInstallProgress = pct
            emit()
          },
        })
        const sysTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
        if (existsSync(sysTar)) {
          await execFileAsync(sysTar, ['-xf', tempArchive, '-C', extractDir], { windowsHide: true, timeout: 45_000 })
        } else {
          await execFileAsync('powershell.exe', [
            '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
            `Expand-Archive -LiteralPath '${tempArchive.replaceAll("'", "''")}' -DestinationPath '${extractDir.replaceAll("'", "''")}' -Force`,
          ], { windowsHide: true, timeout: 60_000 })
        }
        const unpackedExe = join(extractDir, 'ngrok.exe')
        if (!isValidBinaryFile(unpackedExe, 1_000_000)) throw new Error('解压 ngrok.exe 失败。')
        await atomicRenameWithRetry(unpackedExe, exePath)
        cachedNgrokInfo = { installed: true, path: exePath, checkedAt: Date.now() }
        return { installed: true, path: exePath }
      }

      if (process.platform === 'linux' || process.platform === 'darwin') {
        const isMac = process.platform === 'darwin'
        tempArchive = join(binDir, isMac ? `ngrok-${process.pid}.tmp.zip` : `ngrok-${process.pid}.tmp.tgz`)
        const binPath = join(binDir, 'ngrok')
        const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
        const downloadUrl = isMac
          ? `https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-darwin-${arch}.zip`
          : `https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-${arch}.tgz`
        await downloadFileWithWatchdog({
          urls: [downloadUrl],
          destPath: tempArchive,
          minBytes: 2 * 1024 * 1024,
          fetchImpl,
          onProgress: pct => {
            ngrokInstallProgress = pct
            emit()
          },
        })
        await execFileAsync(isMac ? 'unzip' : 'tar', isMac ? ['-o', tempArchive, '-d', extractDir] : ['-xzf', tempArchive, '-C', extractDir], { timeout: 45_000 })
        const unpackedBin = join(extractDir, 'ngrok')
        await chmod(unpackedBin, 0o755)
        if (!isValidBinaryFile(unpackedBin, 1_000_000)) throw new Error('解压 ngrok 失败。')
        await atomicRenameWithRetry(unpackedBin, binPath)
        cachedNgrokInfo = { installed: true, path: binPath, checkedAt: Date.now() }
        return { installed: true, path: binPath }
      }

      throw new Error('请使用包管理器安装 ngrok（如 brew install ngrok）。')
    } catch (err) {
      lastError = `安装 ngrok 失败：${err instanceof Error ? err.message : String(err)}`
      throw err
    } finally {
      if (tempArchive) await rm(tempArchive, { force: true }).catch(() => {})
      await rm(extractDir, { recursive: true, force: true }).catch(() => {})
      installingNgrok = false
      ngrokInstallProgress = 0
      emit()
    }
  }

  async function startCloudflareLogin({ force = false, suppressAutoBrowser = false } = {}) {
    if (force && existsSync(certPemPath())) {
      await rm(certPemPath(), { force: true }).catch(() => {})
    }
    if (!force && hasValidCertPem()) {
      loginState = 'authenticated'
      loginError = ''
      emit()
      return { authenticated: true, loginUrl: '' }
    }
    await refreshEnvironmentAsync({ force: !cachedCfInfo.installed })
    const binInfo = cachedCfInfo.installed ? cachedCfInfo : detectCloudflared(configuredBin, dataDir)
    if (!binInfo.installed) throw new Error('请先安装 cloudflared 组件。')
    stopLogin()
    loginState = 'waiting'
    loginUrl = ''
    loginError = ''
    emit()

    const sysProxy = await detectActiveSystemProxy()

    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false
      let stderrBuf = ''
      const childEnv = { ...process.env }
      if (sysProxy) {
        childEnv.HTTPS_PROXY = sysProxy
        childEnv.HTTP_PROXY = sysProxy
        childEnv.NO_PROXY = '127.0.0.1,localhost,::1'
      }
      if (suppressAutoBrowser) {
        childEnv.BROWSER = 'echo'
      }

      const proc = spawn(binInfo.path, ['tunnel', 'login'], {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      loginChild = proc

      // Clean up abandoned login process after 5 minutes
      loginTimeoutTimer = setTimeout(() => {
        if (loginChild === proc) {
          stopLogin()
          if (!hasValidCertPem()) {
            loginState = 'error'
            loginError = '浏览器授权等待超时，请重新点击登录授权。'
            emit()
          }
        }
      }, 300_000)
      loginTimeoutTimer.unref?.()

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          resolvePromise({ authenticated: hasValidCertPem(), loginUrl })
        }
      }, 8000)

      const onData = chunk => {
        if (loginChild !== proc) return
        const text = String(chunk)
        stderrBuf = (stderrBuf + text).slice(-1200)
        const match = text.match(LOGIN_URL_RE)
        if (match && !loginUrl) {
          loginUrl = match[0]
          emit()
          if (!settled) {
            settled = true
            clearTimeout(timer)
            resolvePromise({ authenticated: false, loginUrl })
          }
        }
      }
      proc.stdout?.on('data', onData)
      proc.stderr?.on('data', onData)
      proc.on('error', err => {
        if (loginChild !== proc) return
        loginChild = null
        loginState = 'error'
        loginError = err.message
        emit()
        if (!settled) {
          settled = true
          clearTimeout(timer)
          rejectPromise(err)
        }
      })
      proc.on('exit', code => {
        if (loginChild === proc) loginChild = null
        if (loginTimeoutTimer) {
          clearTimeout(loginTimeoutTimer)
          loginTimeoutTimer = null
        }
        if (hasValidCertPem()) {
          loginState = 'authenticated'
          loginUrl = ''
          loginError = ''
        } else if (code !== 0 && code !== null) {
          loginState = 'error'
          const errLine = stderrBuf.trim().split(/\r?\n/).pop() || ''
          loginError = errLine ? `授权未完成：${errLine.slice(0, 180)}` : 'Cloudflare 登录授权未完成。'
        } else if (loginState === 'waiting') {
          loginState = 'idle'
        }
        emit()
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolvePromise({ authenticated: hasValidCertPem(), loginUrl })
        }
      })
    })
  }

  async function setupNamedTunnel({ tunnelName, hostname }) {
    const cleanHost = normalizeHostname(hostname)
    const cleanName = String(tunnelName || '').trim() || deriveTunnelNameFromHostname(cleanHost)
    if (!/^[a-zA-Z0-9_-]{2,64}$/.test(cleanName)) {
      throw new Error('隧道名称需为 2–64 位字母、数字、下划线或连字符。')
    }
    const binInfo = detectCloudflared(configuredBin, dataDir)
    if (!binInfo.installed) throw new Error('请先安装 cloudflared。')
    if (!hasValidCertPem()) throw new Error('请先完成 Cloudflare 登录授权。')

    const isolatedCfg = ensureIsolatedCloudflaredConfig(dataDir)
    const cmdEnv = { ...process.env }
    const sysProxy = await detectActiveSystemProxy()
    if (sysProxy) {
      cmdEnv.HTTPS_PROXY = sysProxy
      cmdEnv.HTTP_PROXY = sysProxy
      cmdEnv.NO_PROXY = '127.0.0.1,localhost,::1'
    }
    let tunnelId = ''
    let tunnelToken = ''
    try {
      const { stdout, stderr } = await execFileAsync(binInfo.path, ['tunnel', '--config', isolatedCfg, 'create', cleanName], {
        env: cmdEnv,
        windowsHide: true,
        timeout: 30000,
      })
      const idMatch = `${stdout}\n${stderr}`.match(UUID_RE)
      if (idMatch) tunnelId = idMatch[0]
    } catch (error) {
      const combined = `${error?.stdout || ''}\n${error?.stderr || ''}\n${error?.message || ''}`
      if (!/already exists/i.test(combined)) {
        throw new Error(`创建隧道失败：${combined.trim().slice(0, 220)}`)
      }
      const { stdout } = await execFileAsync(binInfo.path, ['tunnel', '--config', isolatedCfg, 'list', '--output', 'json'], {
        env: cmdEnv,
        windowsHide: true,
        timeout: 20000,
      })
      const list = JSON.parse(stdout || '[]')
      const found = Array.isArray(list) ? list.find(t => t?.name === cleanName && !t?.deleted_at) : null
      if (found?.id) {
        tunnelId = found.id
        const localCred = join(homedir(), '.cloudflared', `${tunnelId}.json`)
        if (!existsSync(localCred)) {
          const { stdout: tokOut } = await execFileAsync(binInfo.path, ['tunnel', '--config', isolatedCfg, 'token', tunnelId], {
            env: cmdEnv,
            windowsHide: true,
            timeout: 20000,
          })
          tunnelToken = String(tokOut || '').trim()
        }
      }
    }

    const targetRef = tunnelId || cleanName
    await execFileAsync(binInfo.path, ['tunnel', '--config', isolatedCfg, 'route', 'dns', '--overwrite-dns', targetRef, cleanHost], {
      env: cmdEnv,
      windowsHide: true,
      timeout: 30000,
    })

    return {
      tunnelRef: targetRef,
      tunnelToken,
      tunnelName: cleanName,
      publicUrl: `https://${cleanHost}`,
      hostname: cleanHost,
    }
  }

  function getDynamicUrl() {
    return status === 'running' ? dynamicUrl : ''
  }

  function snapshot() {
    // Opportunistically refresh async cache in background if TTL expired — zero blocking!
    void refreshEnvironmentAsync()

    const authenticated = hasValidCertPem()
    if (authenticated && loginState !== 'authenticated') {
      loginState = 'authenticated'
      loginUrl = ''
    }
    return {
      status,
      mode: activeMode,
      error: lastError,
      dynamicUrl,
      quickUrl: activeMode === 'quick' ? dynamicUrl : '',
      installing,
      installProgress,
      installingNgrok,
      ngrokInstallProgress,
      binaryInstalled: cachedCfInfo.installed,
      binaryPath: cachedCfInfo.path,
      authenticated,
      loginState: authenticated ? 'authenticated' : loginState,
      loginUrl,
      loginError,
      ngrokInstalled: cachedNgrokInfo.installed,
      ngrokPath: cachedNgrokInfo.path,
      tailscale: cachedTsInfo,
    }
  }

  return {
    sync,
    stop,
    dispose,
    installCloudflared,
    installNgrok,
    startCloudflareLogin,
    setupNamedTunnel,
    getDynamicUrl,
    refreshEnvironmentAsync,
    snapshot,
  }
}
