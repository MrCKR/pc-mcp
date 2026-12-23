import { execFile, spawn, spawnSync } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { normalizeHostname } from './contract.js'
import { defaultDataDir } from './store.js'

const execFileAsync = promisify(execFile)
const QUICK_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i
const NGROK_URL_RE = /https:\/\/[a-z0-9.-]+\.ngrok(?:-free)?\.(?:app|dev|io|pizza)/i
const LOGIN_URL_RE = /https:\/\/dash\.cloudflare\.com\/argotunnel[^\s"'<>]+/i
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

export function certPemPath() {
  return join(homedir(), '.cloudflared', 'cert.pem')
}

export function ensureIsolatedCloudflaredConfig(dataDir = defaultDataDir()) {
  mkdirSync(dataDir, { recursive: true })
  const cfgPath = join(dataDir, 'cf-isolated.yml')
  // Prevents cloudflared from reading ~/.cloudflared/config.yml ingress rules (which cause 404 hijacks!).
  writeFileSync(cfgPath, '# PC-MCP isolated cloudflared config\n{}\n', 'utf8')
  return cfgPath
}

export function detectCloudflared(configured = 'cloudflared', dataDir = defaultDataDir()) {
  const candidate = (configured || 'cloudflared').trim()
  if (candidate !== 'cloudflared') {
    return { installed: existsSync(candidate), path: candidate }
  }
  const managedBin = join(dataDir, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')
  if (existsSync(managedBin)) return { installed: true, path: managedBin }
  if (process.platform === 'win32') {
    const common = [
      join(process.env.ProgramFiles || 'C:\\Program Files', 'cloudflared', 'cloudflared.exe'),
      join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'cloudflared', 'cloudflared.exe'),
      join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe'),
    ]
    for (const file of common) {
      if (file && existsSync(file)) return { installed: true, path: file }
    }
  }
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['cloudflared'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 3500,
  })
  if (probe.status === 0 && probe.stdout) {
    const first = probe.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (first) return { installed: true, path: first }
  }
  return { installed: false, path: candidate }
}

export function detectNgrok(dataDir = defaultDataDir()) {
  const managedBin = join(dataDir, 'bin', process.platform === 'win32' ? 'ngrok.exe' : 'ngrok')
  if (existsSync(managedBin)) return { installed: true, path: managedBin }
  if (process.platform === 'win32') {
    const wingetBin = join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ngrok.exe')
    if (wingetBin && existsSync(wingetBin)) return { installed: true, path: wingetBin }
  }
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['ngrok'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 3500,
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
    for (const file of ['/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale']) {
      if (existsSync(file)) return { installed: true, path: file }
    }
  }
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['tailscale'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 3500,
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
  if (mode === 'quick') {
    return ['tunnel', ...cfgArgs, '--no-autoupdate', '--url', `http://127.0.0.1:${settings.port}`]
  }
  const credFile = join(homedir(), '.cloudflared', `${settings.tunnelName}.json`)
  const args = ['tunnel', ...cfgArgs, '--no-autoupdate']
  if (existsSync(credFile)) {
    args.push('--credentials-file', credFile)
  }
  args.push('run', '--url', `http://127.0.0.1:${settings.port}`, settings.tunnelName)
  return args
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

export function createTunnelManager({ dataDir = defaultDataDir(), onUpdate } = {}) {
  let child = null
  let loginChild = null
  let status = 'stopped'
  let lastError = ''
  let dynamicUrl = ''
  let activeKey = ''
  let activeMode = 'none'
  let tailscaleFunnelActive = false
  let configuredBin = 'cloudflared'
  let loginState = 'idle'
  let loginUrl = ''
  let loginError = ''
  let installing = false
  let installingNgrok = false

  function emit() {
    try { onUpdate?.(snapshot()) } catch {}
  }

  function stopLogin() {
    if (!loginChild) return
    const current = loginChild
    loginChild = null
    try { current.kill() } catch {}
  }

  function stop() {
    activeKey = ''
    dynamicUrl = ''
    if (tailscaleFunnelActive) {
      tailscaleFunnelActive = false
      const ts = detectTailscale()
      if (ts.installed) {
        try {
          spawnSync(ts.path, ['funnel', '--https=443', 'off'], { windowsHide: true, timeout: 4000 })
        } catch {}
      }
    }
    if (!child) {
      status = 'stopped'
      emit()
      return
    }
    const current = child
    child = null
    status = 'stopped'
    try { current.kill() } catch {}
    emit()
  }

  function dispose() {
    stop()
    stopLogin()
  }

  function startCloudflaredTunnel(settings, mode) {
    const binInfo = detectCloudflared(configuredBin, dataDir)
    if (!binInfo.installed) {
      status = 'error'
      lastError = '未检测到 cloudflared，请点击「一键安装」。'
      emit()
      return
    }
    const isolatedCfg = ensureIsolatedCloudflaredConfig(dataDir)
    const args = buildTunnelArgs(settings, isolatedCfg)
    status = 'starting'
    lastError = ''
    dynamicUrl = ''
    emit()

    const proc = spawn(binInfo.path, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child = proc

    const onOutput = chunk => {
      if (child !== proc) return
      const text = String(chunk)
      if (mode === 'quick' && !dynamicUrl) {
        const match = text.match(QUICK_URL_RE)
        if (match) {
          dynamicUrl = match[0].replace(/\/+$/, '')
          status = 'running'
          emit()
        }
      }
      if (/Registered tunnel connection|Connection .* registered/i.test(text)) {
        if (mode === 'named' || dynamicUrl) {
          status = 'running'
          emit()
        }
      }
      if (/ERR |error=/i.test(text) && status !== 'running') {
        const line = text.trim().split(/\r?\n/).find(l => /ERR |error=/i.test(l))
        if (line) {
          lastError = line.slice(0, 220)
          emit()
        }
      }
    }

    proc.stdout?.on('data', onOutput)
    proc.stderr?.on('data', onOutput)
    proc.on('error', err => {
      if (child !== proc) return
      child = null
      status = 'error'
      lastError = `启动 cloudflared 失败：${err.message}`
      emit()
    })
    proc.on('exit', (code, sig) => {
      if (child !== proc) return
      child = null
      if (status !== 'stopped') {
        status = 'error'
        lastError = lastError || `cloudflared 已退出（code=${code ?? 'null'}, signal=${sig ?? 'null'}）`
        emit()
      }
    })
  }

  function startNgrokTunnel(settings) {
    const binInfo = detectNgrok(dataDir)
    if (!binInfo.installed) {
      status = 'error'
      lastError = '未检测到 ngrok，请点击下方「一键自动下载安装」。'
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
    dynamicUrl = settings.ngrokDomain ? `https://${settings.ngrokDomain}` : ''
    emit()

    const proc = spawn(binInfo.path, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child = proc

    const onOutput = chunk => {
      if (child !== proc) return
      const text = String(chunk)
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue
        const urlMatch = line.match(NGROK_URL_RE)
        if (urlMatch) {
          dynamicUrl = urlMatch[0].replace(/\/+$/, '')
          status = 'running'
          emit()
        }
        try {
          const obj = JSON.parse(line)
          if (obj.url && String(obj.url).startsWith('https://')) {
            dynamicUrl = String(obj.url).replace(/\/+$/, '')
            status = 'running'
            emit()
          }
          if ((obj.lvl === 'eror' || obj.lvl === 'crit' || obj.err) && obj.err && obj.err !== '<nil>') {
            lastError = String(obj.err).slice(0, 240)
            status = 'error'
            emit()
          }
        } catch {}
      }
    }

    proc.stdout?.on('data', onOutput)
    proc.stderr?.on('data', onOutput)
    proc.on('error', err => {
      if (child !== proc) return
      child = null
      status = 'error'
      lastError = `启动 ngrok 失败：${err.message}`
      emit()
    })
    proc.on('exit', code => {
      if (child !== proc) return
      child = null
      if (status !== 'stopped') {
        status = 'error'
        lastError = lastError || `ngrok 已退出（code=${code ?? 'null'}）`
        emit()
      }
    })
  }

  function startTailscaleFunnel(settings) {
    const info = inspectTailscaleStatus()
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

    // Try modern `tailscale funnel --bg --yes <port>` first, fallback to `tailscale funnel --bg <port>`
    let res = spawnSync(info.path, ['funnel', '--bg', '--yes', String(settings.port)], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 12000,
    })
    if (res.status !== 0 && /unknown flag: --yes/i.test(`${res.stdout}\n${res.stderr}`)) {
      res = spawnSync(info.path, ['funnel', '--bg', String(settings.port)], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 12000,
      })
    }

    if (res.status !== 0) {
      const msg = `${res.stderr || ''}\n${res.stdout || ''}`.trim()
      status = 'error'
      lastError = msg
        ? `开启 Tailscale Funnel 失败：${msg.slice(0, 220)}`
        : '开启 Tailscale Funnel 失败，请确认已在 Tailscale 控制台启用 HTTPS 与 Funnel。'
      emit()
      return
    }

    tailscaleFunnelActive = true
    dynamicUrl = info.url
    status = 'running'
    lastError = ''
    emit()
  }

  function sync(settings, { forceRestart = false } = {}) {
    if (!settings.enabled) {
      stop()
      return
    }
    configuredBin = settings.tunnelBin || 'cloudflared'
    const mode = settings.tunnelMode || 'none'
    activeMode = mode

    if (mode === 'none' || (mode === 'named' && !settings.tunnelName)) {
      stop()
      lastError = ''
      return
    }

    const key = [
      mode,
      settings.port,
      mode === 'named' ? `${configuredBin}|${settings.tunnelName}` : '',
      mode === 'quick' ? configuredBin : '',
      mode === 'ngrok' ? `${settings.ngrokAuthToken}|${settings.ngrokDomain}` : '',
    ].join('|')

    if (!forceRestart && activeKey === key && (child || tailscaleFunnelActive) && status !== 'error') {
      return
    }

    stop()
    activeKey = key

    try {
      if (mode === 'quick' || mode === 'named') {
        startCloudflaredTunnel(settings, mode)
      } else if (mode === 'ngrok') {
        startNgrokTunnel(settings)
      } else if (mode === 'tailscale') {
        startTailscaleFunnel(settings)
      }
    } catch (error) {
      status = 'error'
      lastError = error instanceof Error ? error.message : String(error)
      emit()
    }
  }

  async function installCloudflared() {
    const existing = detectCloudflared(configuredBin, dataDir)
    if (existing.installed) return existing
    if (installing) throw new Error('正在安装 cloudflared，请稍候…')
    installing = true
    emit()
    try {
      if (process.platform === 'win32') {
        const dest = join(dataDir, 'bin', 'cloudflared.exe')
        await mkdir(dirname(dest), { recursive: true })
        const downloadUrl = process.arch === 'arm64'
          ? 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-arm64.exe'
          : 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
        const res = await fetch(downloadUrl)
        if (!res.ok || !res.body) throw new Error(`下载 cloudflared 失败 (HTTP ${res.status})`)
        await pipeline(Readable.fromWeb(res.body), createWriteStream(dest))
        return { installed: true, path: dest }
      }
      if (process.platform === 'linux') {
        const dest = join(dataDir, 'bin', 'cloudflared')
        await mkdir(dirname(dest), { recursive: true })
        const downloadUrl = process.arch === 'arm64'
          ? 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64'
          : 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64'
        const res = await fetch(downloadUrl)
        if (!res.ok || !res.body) throw new Error(`下载 cloudflared 失败 (HTTP ${res.status})`)
        await pipeline(Readable.fromWeb(res.body), createWriteStream(dest))
        await chmod(dest, 0o755)
        return { installed: true, path: dest }
      }
      await execFileAsync('brew', ['install', 'cloudflared'], { timeout: 180000 })
      const after = detectCloudflared('cloudflared', dataDir)
      if (!after.installed) throw new Error('未检测到 cloudflared，请手动安装。')
      return after
    } finally {
      installing = false
      emit()
    }
  }

  async function installNgrok() {
    const existing = detectNgrok(dataDir)
    if (existing.installed) return existing
    if (installingNgrok) throw new Error('正在下载安装 ngrok，请稍候…')
    installingNgrok = true
    emit()
    try {
      const binDir = join(dataDir, 'bin')
      await mkdir(binDir, { recursive: true })
      if (process.platform === 'win32') {
        const zipPath = join(binDir, 'ngrok.zip')
        const exePath = join(binDir, 'ngrok.exe')
        const downloadUrl = process.arch === 'arm64'
          ? 'https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-windows-arm64.zip'
          : 'https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-windows-amd64.zip'
        const res = await fetch(downloadUrl)
        if (!res.ok || !res.body) throw new Error(`下载 ngrok 失败 (HTTP ${res.status})`)
        await pipeline(Readable.fromWeb(res.body), createWriteStream(zipPath))
        await execFileAsync('powershell.exe', [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
          `Expand-Archive -LiteralPath '${zipPath.replaceAll("'", "''")}' -DestinationPath '${binDir.replaceAll("'", "''")}' -Force`,
        ], { windowsHide: true, timeout: 30000 })
        await rm(zipPath, { force: true }).catch(() => {})
        if (!existsSync(exePath)) throw new Error('解压 ngrok.exe 失败。')
        return { installed: true, path: exePath }
      }
      if (process.platform === 'linux') {
        const tgzPath = join(binDir, 'ngrok.tgz')
        const binPath = join(binDir, 'ngrok')
        const downloadUrl = process.arch === 'arm64'
          ? 'https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-arm64.tgz'
          : 'https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-amd64.tgz'
        const res = await fetch(downloadUrl)
        if (!res.ok || !res.body) throw new Error(`下载 ngrok 失败 (HTTP ${res.status})`)
        await pipeline(Readable.fromWeb(res.body), createWriteStream(tgzPath))
        await execFileAsync('tar', ['-xzf', tgzPath, '-C', binDir], { timeout: 30000 })
        await rm(tgzPath, { force: true }).catch(() => {})
        await chmod(binPath, 0o755)
        if (!existsSync(binPath)) throw new Error('解压 ngrok 失败。')
        return { installed: true, path: binPath }
      }
      throw new Error('请使用包管理器安装 ngrok（如 brew install ngrok）。')
    } finally {
      installingNgrok = false
      emit()
    }
  }

  async function startCloudflareLogin() {
    if (existsSync(certPemPath())) {
      loginState = 'authenticated'
      loginError = ''
      emit()
      return { authenticated: true, loginUrl: '' }
    }
    const binInfo = detectCloudflared(configuredBin, dataDir)
    if (!binInfo.installed) throw new Error('请先点击一键安装 cloudflared。')
    stopLogin()
    loginState = 'waiting'
    loginUrl = ''
    loginError = ''
    emit()

    return new Promise((resolve, reject) => {
      let settled = false
      const proc = spawn(binInfo.path, ['tunnel', 'login'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
      loginChild = proc

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true
          resolve({ authenticated: existsSync(certPemPath()), loginUrl })
        }
      }, 8000)

      const onData = chunk => {
        const text = String(chunk)
        const match = text.match(LOGIN_URL_RE)
        if (match && !loginUrl) {
          loginUrl = match[0]
          emit()
          if (!settled) {
            settled = true
            clearTimeout(timer)
            resolve({ authenticated: false, loginUrl })
          }
        }
      }
      proc.stdout?.on('data', onData)
      proc.stderr?.on('data', onData)
      proc.on('error', err => {
        loginChild = null
        loginState = 'error'
        loginError = err.message
        emit()
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(err)
        }
      })
      proc.on('exit', () => {
        if (loginChild === proc) loginChild = null
        if (existsSync(certPemPath())) {
          loginState = 'authenticated'
          loginError = ''
        } else if (loginState === 'waiting') {
          loginState = 'idle'
        }
        emit()
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve({ authenticated: existsSync(certPemPath()), loginUrl })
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
    if (!existsSync(certPemPath())) throw new Error('请先完成 Cloudflare 登录授权。')

    const isolatedCfg = ensureIsolatedCloudflaredConfig(dataDir)
    let tunnelId = ''
    try {
      const { stdout, stderr } = await execFileAsync(binInfo.path, ['tunnel', '--config', isolatedCfg, 'create', cleanName], {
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
        windowsHide: true,
        timeout: 20000,
      })
      const list = JSON.parse(stdout || '[]')
      const found = Array.isArray(list) ? list.find(t => t?.name === cleanName && !t?.deleted_at) : null
      if (found?.id) tunnelId = found.id
    }

    const targetRef = tunnelId || cleanName
    await execFileAsync(binInfo.path, ['tunnel', '--config', isolatedCfg, 'route', 'dns', '--overwrite-dns', targetRef, cleanHost], {
      windowsHide: true,
      timeout: 30000,
    })

    return {
      tunnelRef: targetRef,
      tunnelName: cleanName,
      publicUrl: `https://${cleanHost}`,
      hostname: cleanHost,
    }
  }

  function snapshot() {
    const cfInfo = detectCloudflared(configuredBin, dataDir)
    const ngrokInfo = detectNgrok(dataDir)
    const tsInfo = inspectTailscaleStatus()
    const authenticated = existsSync(certPemPath())
    if (authenticated && loginState !== 'authenticated') {
      loginState = 'authenticated'
    }
    return {
      status,
      mode: activeMode,
      error: lastError,
      dynamicUrl,
      quickUrl: activeMode === 'quick' ? dynamicUrl : '',
      installing,
      installingNgrok,
      binaryInstalled: cfInfo.installed,
      binaryPath: cfInfo.path,
      authenticated,
      loginState: authenticated ? 'authenticated' : loginState,
      loginUrl,
      loginError,
      ngrokInstalled: ngrokInfo.installed,
      ngrokPath: ngrokInfo.path,
      tailscale: tsInfo,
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
    snapshot,
  }
}
