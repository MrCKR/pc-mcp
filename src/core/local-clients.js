import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_VERSION } from './contract.js'
import { defaultDataDir } from './store.js'

const RAW_SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const UNPACKED_SRC_DIR = RAW_SRC_DIR.replace(/([\\/])app\.asar([\\/]|$)/, '$1app.asar.unpacked$2')
const SOURCE_SRC_DIR = existsSync(UNPACKED_SRC_DIR) ? UNPACKED_SRC_DIR : RAW_SRC_DIR

const STDIO_HTTP_PROXY_PS1 = `$ErrorActionPreference = 'Stop'
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
try {
  [Console]::InputEncoding = $utf8NoBom
  [Console]::OutputEncoding = $utf8NoBom
} catch {}
$OutputEncoding = $utf8NoBom
$stdinReader = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8NoBom)
$stdoutWriter = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8NoBom)
$stdoutWriter.AutoFlush = $true
Add-Type -AssemblyName System.Net.Http

$dataDir = if ($env:PC_MCP_DATA_DIR) { $env:PC_MCP_DATA_DIR } else { Split-Path -Parent $PSScriptRoot }
$settingsPath = Join-Path $dataDir 'settings.json'
$livePath = Join-Path $dataDir 'live-status.json'
$exeRecordPath = Join-Path $PSScriptRoot 'portable-exe.txt'

function Get-EndpointConfig {
  $port = 17880
  $endpointPath = '/mcp'
  $accessKey = ''
  if (Test-Path -LiteralPath $settingsPath) {
    try {
      $cfg = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($cfg.port) { $port = [int]$cfg.port }
      if ($cfg.endpointPath) { $endpointPath = [string]$cfg.endpointPath }
      if ($cfg.accessKey) { $accessKey = [string]$cfg.accessKey }
    } catch {}
  }
  if (Test-Path -LiteralPath $livePath) {
    try {
      $live = Get-Content -LiteralPath $livePath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($live.running -eq $true -and $live.pid -and $live.localUrl -and (Get-Process -Id ([int]$live.pid) -ErrorAction SilentlyContinue)) {
        $liveUri = [Uri][string]$live.localUrl
        return @{ Url = [string]$live.localUrl; Port = $liveUri.Port; Key = $accessKey }
      }
    } catch {}
  }
  return @{ Url = "http://127.0.0.1:$port$endpointPath"; Port = $port; Key = $accessKey }
}

function Test-LocalPort([int]$Port) {
  $tcp = [System.Net.Sockets.TcpClient]::new()
  try {
    $iar = $tcp.BeginConnect('127.0.0.1', $Port, $null, $null)
    if ($iar.AsyncWaitHandle.WaitOne(250) -and $tcp.Connected) {
      $tcp.EndConnect($iar)
      return $true
    }
  } catch {} finally {
    $tcp.Dispose()
  }
  return $false
}

function Write-JsonRpcError($ReqId, [int]$Code, [string]$Message) {
  $payload = [ordered]@{
    jsonrpc = '2.0'
    id = $ReqId
    error = [ordered]@{ code = $Code; message = $Message }
  } | ConvertTo-Json -Compress -Depth 5
  $stdoutWriter.WriteLine($payload)
}

$ep = Get-EndpointConfig
if (-not (Test-LocalPort $ep.Port) -and (Test-Path -LiteralPath $exeRecordPath)) {
  $exePath = (Get-Content -LiteralPath $exeRecordPath -Raw -Encoding UTF8).Trim()
  if ($exePath -and (Test-Path -LiteralPath $exePath)) {
    try {
      Start-Process -FilePath $exePath -ArgumentList '--hidden' -WindowStyle Hidden | Out-Null
      for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Milliseconds 250
        $ep = Get-EndpointConfig
        if (Test-LocalPort $ep.Port) { break }
      }
    } catch {}
  }
}

$client = [System.Net.Http.HttpClient]::new()
$client.Timeout = [TimeSpan]::FromMinutes(10)
$mcpSessionId = ''

while ($null -ne ($line = $stdinReader.ReadLine())) {
  $trimmed = $line.Trim()
  if (-not $trimmed) { continue }

  $hasId = $false
  $reqId = $null
  try {
    $parsedReq = $trimmed | ConvertFrom-Json
    if ($parsedReq -is [System.Array]) {
      $hasId = ($parsedReq.Count -gt 0)
    } elseif ($null -ne $parsedReq -and $parsedReq.PSObject.Properties.Match('id').Count -gt 0) {
      $hasId = $true
      $reqId = $parsedReq.id
    }
  } catch {
    Write-JsonRpcError $null -32700 'Invalid JSON on stdio input'
    continue
  }

  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    $req = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Post, $ep.Url)
    $req.Headers.Accept.ParseAdd('application/json')
    if ($ep.Key) {
      $req.Headers.Authorization = [System.Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $ep.Key)
    }
    if ($mcpSessionId) {
      $req.Headers.TryAddWithoutValidation('Mcp-Session-Id', $mcpSessionId) | Out-Null
    }
    $req.Content = [System.Net.Http.StringContent]::new($trimmed, $utf8NoBom, 'application/json')
    try {
      $resp = $client.SendAsync($req).GetAwaiter().GetResult()
      if (($resp.StatusCode -eq 401 -or $resp.StatusCode -eq 404) -and $attempt -eq 0) {
        $ep = Get-EndpointConfig
        $mcpSessionId = ''
        continue
      }
      $sidValues = $null
      if ($resp.Headers.TryGetValues('Mcp-Session-Id', [ref]$sidValues)) {
        foreach ($v in $sidValues) { if ($v) { $mcpSessionId = $v; break } }
      }
      $bytes = $resp.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
      $body = if ($bytes -and $bytes.Length -gt 0) { $utf8NoBom.GetString($bytes).Trim() } else { '' }

      if (-not $resp.IsSuccessStatusCode) {
        $isJsonRpc = $false
        if ($body.StartsWith('{')) {
          try {
            $errObj = $body | ConvertFrom-Json
            if ($errObj.jsonrpc -eq '2.0') { $isJsonRpc = $true }
          } catch {}
        }
        if ($isJsonRpc) {
          $stdoutWriter.WriteLine($body)
        } elseif ($hasId) {
          Write-JsonRpcError $reqId -32000 "PC-MCP HTTP $([int]$resp.StatusCode): $body"
        }
        break
      }

      if ($body) {
        $stdoutWriter.WriteLine($body)
      }
      break
    } catch {
      if ($attempt -eq 0) {
        $ep = Get-EndpointConfig
        continue
      }
      if ($hasId) {
        Write-JsonRpcError $reqId -32000 "PC-MCP local service unreachable: $($_.Exception.Message)"
      }
    } finally {
      $req.Dispose()
    }
  }
}
$client.Dispose()
`

let cachedSystemNode = undefined
const syncedDataDirs = new Set()

function isNode20OrNewer(binPath) {
  if (!binPath || !existsSync(binPath)) return false
  // Never persist ephemeral fnm_multishells per-terminal symlinks into long-lived client configs!
  if (/fnm_multishells/i.test(binPath)) return false
  try {
    const res = spawnSync(binPath, ['-p', 'process.versions.node.split(".")[0]'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    })
    if (res.status !== 0) return false
    const major = Number.parseInt(String(res.stdout || '').trim(), 10)
    return Number.isFinite(major) && major >= 20
  } catch {
    return false
  }
}

export function findSystemNodeBinary() {
  if (!process.versions?.electron && /node(\.exe)?$/i.test(process.execPath) && !/fnm_multishells/i.test(process.execPath)) {
    return process.execPath
  }
  if (cachedSystemNode) return cachedSystemNode

  const candidates = []
  if (process.platform === 'win32') {
    candidates.push(join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'))
    if (process.env.NVM_SYMLINK) candidates.push(join(process.env.NVM_SYMLINK, 'node.exe'))
    if (process.env.VOLTA_HOME) candidates.push(join(process.env.VOLTA_HOME, 'bin', 'node.exe'))
    try {
      const whereRes = spawnSync('where.exe', ['node'], { encoding: 'utf8', timeout: 3000, windowsHide: true })
      if (whereRes.status === 0 && whereRes.stdout) {
        for (const line of whereRes.stdout.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (trimmed) candidates.push(trimmed)
        }
      }
    } catch {}
    candidates.push(join(homedir(), '.pc-mcp', 'runtime', 'node.exe'))
  } else {
    candidates.push('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node', join(homedir(), '.pc-mcp', 'runtime', 'node'))
    try {
      const whichRes = spawnSync('which', ['node'], { encoding: 'utf8', timeout: 3000 })
      if (whichRes.status === 0 && whichRes.stdout?.trim()) {
        candidates.push(whichRes.stdout.trim())
      }
    } catch {}
  }

  const seen = new Set()
  for (const candidate of candidates) {
    const key = process.platform === 'win32' ? candidate.toLowerCase() : candidate
    if (seen.has(key)) continue
    seen.add(key)
    if (isNode20OrNewer(candidate)) {
      cachedSystemNode = candidate
      return candidate
    }
  }

  return null
}

/**
 * Copies the lightweight zero-dependency CLI & core modules (~130 KB) into
 * `<dataDir>/runtime/` (`%APPDATA%\pc-mcp\runtime\` on Windows) so local `stdio`
 * client configs never point to a single-file portable EXE's ephemeral `%TEMP%` extraction dir.
 */
export function syncPersistentStdioRuntime(dataDir = defaultDataDir(), { force = true } = {}) {
  const runtimeDir = join(dataDir, 'runtime')
  const targetSrcDir = join(runtimeDir, 'src')
  const cliPath = join(targetSrcDir, 'cli.js')
  const proxyPs1Path = join(runtimeDir, 'stdio-http-proxy.ps1')

  if (!force && syncedDataDirs.has(dataDir) && existsSync(cliPath) && existsSync(proxyPs1Path)) {
    return { runtimeDir, cliPath, proxyPs1Path }
  }

  mkdirSync(targetSrcDir, { recursive: true })
  writeFileSync(
    join(runtimeDir, 'package.json'),
    JSON.stringify({ name: 'pc-mcp-runtime', version: APP_VERSION, type: 'module', private: true }, null, 2) + '\n',
    'utf8',
  )

  const sameSource = process.platform === 'win32'
    ? resolve(SOURCE_SRC_DIR).toLowerCase() === resolve(targetSrcDir).toLowerCase()
    : resolve(SOURCE_SRC_DIR) === resolve(targetSrcDir)

  if (!sameSource) {
    const srcCli = join(SOURCE_SRC_DIR, 'cli.js')
    const srcCore = join(SOURCE_SRC_DIR, 'core')
    const srcUi = join(SOURCE_SRC_DIR, 'app', 'ui')
    if (existsSync(srcCli)) {
      cpSync(srcCli, cliPath, { force: true })
    }
    if (existsSync(srcCore)) {
      cpSync(srcCore, join(targetSrcDir, 'core'), { recursive: true, force: true })
    }
    if (existsSync(srcUi)) {
      mkdirSync(join(targetSrcDir, 'app'), { recursive: true })
      cpSync(srcUi, join(targetSrcDir, 'app', 'ui'), { recursive: true, force: true })
    }
  }

  writeFileSync(proxyPs1Path, STDIO_HTTP_PROXY_PS1.replaceAll('\n', '\r\n'), 'utf8')

  const portableExe = process.env.PORTABLE_EXECUTABLE_FILE || ''
  if (portableExe && existsSync(portableExe)) {
    writeFileSync(join(runtimeDir, 'portable-exe.txt'), portableExe + '\n', 'utf8')
  }

  syncedDataDirs.add(dataDir)
  return { runtimeDir, cliPath, proxyPs1Path }
}

export function resolveStdioCommandSpec({
  dataDir = defaultDataDir(),
  allowSystemNode = true,
} = {}) {
  const { cliPath, proxyPs1Path } = syncPersistentStdioRuntime(dataDir, { force: false })
  const env = {}
  if (process.env.PC_MCP_DATA_DIR || dataDir !== defaultDataDir()) {
    env.PC_MCP_DATA_DIR = dataDir
  }

  const nodeBin = allowSystemNode ? findSystemNodeBinary() : null
  if (nodeBin) {
    return {
      command: nodeBin,
      args: [cliPath, 'stdio'],
      env,
      mode: 'node-persistent',
    }
  }

  if (process.platform === 'win32') {
    return {
      command: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', proxyPs1Path],
      env,
      mode: 'powershell-http-proxy',
    }
  }

  return {
    command: process.execPath,
    args: [cliPath, 'stdio'],
    env: {
      ...env,
      ...(Boolean(process.versions?.electron) ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    },
    mode: 'exec-fallback',
  }
}

function resolveClaudeDesktopTarget(home, appData) {
  if (process.platform === 'darwin') {
    const dir = join(home, 'Library', 'Application Support', 'Claude')
    return { configPath: join(dir, 'claude_desktop_config.json'), detectDir: dir }
  }
  if (process.platform === 'win32') {
    // Check Microsoft Store / MSIX packaged Claude Desktop first if present
    const pkgsRoot = join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'Packages')
    if (existsSync(pkgsRoot)) {
      try {
        const msix = readdirSync(pkgsRoot).find(name => /^Claude_/i.test(name))
        if (msix) {
          const msixDir = join(pkgsRoot, msix, 'LocalCache', 'Roaming', 'Claude')
          if (existsSync(msixDir)) {
            return { configPath: join(msixDir, 'claude_desktop_config.json'), detectDir: msixDir }
          }
        }
      } catch {}
    }
    const dir = join(appData, 'Claude')
    return { configPath: join(dir, 'claude_desktop_config.json'), detectDir: dir }
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || join(home, '.config')
  const dir = join(xdgConfig, 'Claude')
  return { configPath: join(dir, 'claude_desktop_config.json'), detectDir: dir }
}

function getClientTargets() {
  const home = homedir()
  const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
  const claudeTarget = resolveClaudeDesktopTarget(home, appData)
  return [
    {
      id: 'claude-desktop',
      name: 'Claude Desktop',
      format: 'json',
      rootKey: 'mcpServers',
      configPath: claudeTarget.configPath,
      detectDir: claudeTarget.detectDir,
    },
    {
      id: 'cursor',
      name: 'Cursor',
      format: 'json',
      rootKey: 'mcpServers',
      configPath: join(home, '.cursor', 'mcp.json'),
      detectDir: join(home, '.cursor'),
    },
    {
      id: 'windsurf',
      name: 'Windsurf',
      format: 'json',
      rootKey: 'mcpServers',
      configPath: join(home, '.codeium', 'windsurf', 'mcp_config.json'),
      detectDir: join(home, '.codeium', 'windsurf'),
    },
    {
      id: 'claude-code',
      name: 'Claude Code CLI',
      format: 'json',
      rootKey: 'mcpServers',
      configPath: join(home, '.claude.json'),
      detectDir: join(home, '.claude'),
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      format: 'toml-codex',
      configPath: join(home, '.codex', 'config.toml'),
      detectDir: join(home, '.codex'),
    },
  ]
}

async function atomicWriteText(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${randomBytes(5).toString('hex')}.tmp`
  try {
    await writeFile(tempPath, content, 'utf8')
    for (let i = 0; i < 5; i++) {
      try {
        await rename(tempPath, filePath)
        return
      } catch (err) {
        if (err && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code) && i < 4) {
          await new Promise(r => setTimeout(r, 30 * (i + 1)))
          continue
        }
        throw err
      }
    }
  } catch (err) {
    await unlink(tempPath).catch(() => {})
    throw err
  }
}

const CODEX_PC_MCP_SECTION_RE = /\r?\n?\[mcp_servers\.(?:"pc-mcp"|pc-mcp)(?:\.[^\]]+)?\][\s\S]*?(?=\r?\n\s*\[[A-Za-z0-9_."-]+\]\s*(?:#.*)?$|$)/gm

function escapeTomlString(value) {
  return String(value)
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t')
}

export async function inspectLocalClients() {
  const targets = getClientTargets()
  const out = []
  for (const t of targets) {
    const detected = existsSync(t.configPath) || existsSync(t.detectDir)
    let configured = false
    if (existsSync(t.configPath)) {
      try {
        const raw = (await readFile(t.configPath, 'utf8')).replace(/^\uFEFF/, '')
        if (t.format === 'json') {
          const parsed = JSON.parse(raw)
          configured = Boolean(parsed?.[t.rootKey]?.['pc-mcp'])
        } else if (t.format === 'toml-codex') {
          configured = /\[mcp_servers\.(?:"pc-mcp"|pc-mcp)\]/i.test(raw)
        }
      } catch {}
    }
    out.push({
      id: t.id,
      name: t.name,
      configPath: t.configPath,
      detected,
      configured,
    })
  }
  return out
}

export function buildGenericMcpJsonSnippet({ dataDir = defaultDataDir() } = {}) {
  const spec = resolveStdioCommandSpec({ dataDir })
  const entry = {
    command: spec.command,
    args: spec.args,
    ...(Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
  }
  return JSON.stringify({ mcpServers: { 'pc-mcp': entry } }, null, 2)
}

export async function injectLocalClient(clientId, { dataDir = defaultDataDir() } = {}) {
  const target = getClientTargets().find(t => t.id === clientId)
  if (!target) throw new Error(`未知客户端：${clientId}`)
  syncPersistentStdioRuntime(dataDir, { force: true })
  const spec = resolveStdioCommandSpec({ dataDir })

  if (target.format === 'json') {
    let doc = {}
    if (existsSync(target.configPath)) {
      const raw = (await readFile(target.configPath, 'utf8')).replace(/^\uFEFF/, '')
      if (raw.trim()) {
        try {
          doc = JSON.parse(raw)
        } catch {
          throw new Error(`配置文件不是合法 JSON，为安全起见未自动覆盖：${target.configPath}`)
        }
      }
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) doc = {}
    if (!doc[target.rootKey] || typeof doc[target.rootKey] !== 'object' || Array.isArray(doc[target.rootKey])) {
      doc[target.rootKey] = {}
    }
    doc[target.rootKey]['pc-mcp'] = {
      command: spec.command,
      args: spec.args,
      ...(Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
    }
    await atomicWriteText(target.configPath, JSON.stringify(doc, null, 2) + '\n')
    return { ok: true, clientId, configPath: target.configPath }
  }

  if (target.format === 'toml-codex') {
    let content = existsSync(target.configPath)
      ? (await readFile(target.configPath, 'utf8')).replace(/^\uFEFF/, '')
      : ''
    content = content.replace(CODEX_PC_MCP_SECTION_RE, '').trimEnd()
    const argsToml = spec.args.map(a => `"${escapeTomlString(a)}"`).join(', ')
    let block = `\n\n[mcp_servers.pc-mcp]\ncommand = "${escapeTomlString(spec.command)}"\nargs = [${argsToml}]\n`
    if (Object.keys(spec.env).length > 0) {
      const envPairs = Object.entries(spec.env).map(([k, v]) => `${k} = "${escapeTomlString(v)}"`).join(', ')
      block += `env = { ${envPairs} }\n`
    }
    await atomicWriteText(target.configPath, (content ? content + block : block.trimStart()))
    return { ok: true, clientId, configPath: target.configPath }
  }

  throw new Error(`Unsupported format: ${target.format}`)
}

export async function removeLocalClient(clientId) {
  const target = getClientTargets().find(t => t.id === clientId)
  if (!target || !existsSync(target.configPath)) return { ok: true, clientId }

  if (target.format === 'json') {
    const raw = (await readFile(target.configPath, 'utf8')).replace(/^\uFEFF/, '')
    let doc
    try {
      doc = JSON.parse(raw)
    } catch {
      throw new Error(`配置文件包含非标准 JSON 格式，请手动移除 pc-mcp 项：${target.configPath}`)
    }
    if (doc?.[target.rootKey]?.['pc-mcp']) {
      delete doc[target.rootKey]['pc-mcp']
      await atomicWriteText(target.configPath, JSON.stringify(doc, null, 2) + '\n')
    }
    return { ok: true, clientId }
  }

  if (target.format === 'toml-codex') {
    const raw = (await readFile(target.configPath, 'utf8')).replace(/^\uFEFF/, '')
    const cleaned = raw.replace(CODEX_PC_MCP_SECTION_RE, '').trimEnd()
    await atomicWriteText(target.configPath, cleaned ? cleaned + '\n' : '')
    return { ok: true, clientId }
  }

  return { ok: true, clientId }
}
