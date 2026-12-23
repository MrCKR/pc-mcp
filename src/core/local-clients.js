import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { APP_VERSION } from './contract.js'
import { defaultDataDir } from './store.js'

const RAW_SRC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const UNPACKED_SRC_DIR = RAW_SRC_DIR.replace(/([\\/])app\.asar([\\/]|$)/, '$1app.asar.unpacked$2')

const STDIO_HTTP_PROXY_PS1 = `$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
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
      if ($live.pid -and $live.localUrl -and (Get-Process -Id ([int]$live.pid) -ErrorAction SilentlyContinue)) {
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

$ep = Get-EndpointConfig
if (-not (Test-LocalPort $ep.Port) -and (Test-Path -LiteralPath $exeRecordPath)) {
  $exePath = (Get-Content -LiteralPath $exeRecordPath -Raw -Encoding UTF8).Trim()
  if ($exePath -and (Test-Path -LiteralPath $exePath)) {
    try {
      Start-Process -FilePath $exePath -ArgumentList '--hidden' -WindowStyle Hidden | Out-Null
      for ($i = 0; $i -lt 25; $i++) {
        Start-Sleep -Milliseconds 250
        if (Test-LocalPort $ep.Port) { break }
      }
      $ep = Get-EndpointConfig
    } catch {}
  }
}

$client = [System.Net.Http.HttpClient]::new()
$client.Timeout = [TimeSpan]::FromMinutes(10)
$mcpSessionId = ''

while ($null -ne ($line = [Console]::In.ReadLine())) {
  $trimmed = $line.Trim()
  if (-not $trimmed) { continue }
  $ep = Get-EndpointConfig
  $req = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::Post, $ep.Url)
  $req.Headers.Accept.ParseAdd('application/json')
  if ($ep.Key) {
    $req.Headers.Authorization = [System.Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $ep.Key)
  }
  if ($mcpSessionId) {
    $req.Headers.TryAddWithoutValidation('Mcp-Session-Id', $mcpSessionId) | Out-Null
  }
  $req.Content = [System.Net.Http.StringContent]::new($trimmed, [System.Text.UTF8Encoding]::new($false), 'application/json')
  try {
    $resp = $client.SendAsync($req).GetAwaiter().GetResult()
    $sidValues = $null
    if ($resp.Headers.TryGetValues('Mcp-Session-Id', [ref]$sidValues)) {
      foreach ($v in $sidValues) { if ($v) { $mcpSessionId = $v; break } }
    }
    $bytes = $resp.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
    if ($bytes -and $bytes.Length -gt 0) {
      $body = [System.Text.Encoding]::UTF8.GetString($bytes).Trim()
      if ($body) {
        [Console]::Out.WriteLine($body)
        [Console]::Out.Flush()
      }
    }
  } catch {
    $idMatch = [regex]::Match($trimmed, '"id"\\s*:\\s*([^,\\}\\s]+)')
    if ($idMatch.Success) {
      $idRaw = $idMatch.Groups[1].Value
      $msg = ($_.Exception.Message -replace '\\\\', '\\\\\\\\' -replace '"', '\\"' -replace "[\\r\\n]+", ' ')
      [Console]::Out.WriteLine("{\`"jsonrpc\`":\`"2.0\`",\`"id\`":$idRaw,\`"error\`":{\`"code\`":-32000,\`"message\`":\`"PC-MCP local service unreachable: $msg\`"}}")
      [Console]::Out.Flush()
    }
  } finally {
    $req.Dispose()
  }
}
$client.Dispose()
`

let cachedSystemNode = undefined

function isNode20OrNewer(binPath) {
  if (!binPath || !existsSync(binPath)) return false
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
  if (!process.versions?.electron && /node(\.exe)?$/i.test(process.execPath)) {
    return process.execPath
  }
  if (cachedSystemNode !== undefined) return cachedSystemNode

  const candidates = []
  if (process.platform === 'win32') {
    try {
      const whereRes = spawnSync('where.exe', ['node'], { encoding: 'utf8', timeout: 3000, windowsHide: true })
      if (whereRes.status === 0 && whereRes.stdout) {
        for (const line of whereRes.stdout.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (trimmed) candidates.push(trimmed)
        }
      }
    } catch {}
    candidates.push(join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'))
    if (process.env.NVM_SYMLINK) candidates.push(join(process.env.NVM_SYMLINK, 'node.exe'))
    candidates.push(join(homedir(), '.pc-mcp', 'runtime', 'node.exe'))
  } else {
    try {
      const whichRes = spawnSync('which', ['node'], { encoding: 'utf8', timeout: 3000 })
      if (whichRes.status === 0 && whichRes.stdout?.trim()) {
        candidates.push(whichRes.stdout.trim())
      }
    } catch {}
    candidates.push('/usr/local/bin/node', '/usr/bin/node', join(homedir(), '.pc-mcp', 'runtime', 'node'))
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

  cachedSystemNode = null
  return null
}

/**
 * Copies the lightweight zero-dependency CLI & core modules (~130 KB) into
 * `<dataDir>/runtime/` (`%APPDATA%\pc-mcp\runtime\` on Windows) so local `stdio`
 * client configs never point to a single-file portable EXE's ephemeral `%TEMP%` extraction dir.
 */
export function syncPersistentStdioRuntime(dataDir = defaultDataDir()) {
  const runtimeDir = join(dataDir, 'runtime')
  const targetSrcDir = join(runtimeDir, 'src')
  mkdirSync(targetSrcDir, { recursive: true })

  writeFileSync(
    join(runtimeDir, 'package.json'),
    JSON.stringify({ name: 'pc-mcp-runtime', version: APP_VERSION, type: 'module', private: true }, null, 2) + '\n',
    'utf8',
  )

  const sameSource = process.platform === 'win32'
    ? resolve(UNPACKED_SRC_DIR).toLowerCase() === resolve(targetSrcDir).toLowerCase()
    : resolve(UNPACKED_SRC_DIR) === resolve(targetSrcDir)

  if (!sameSource) {
    const srcCli = join(UNPACKED_SRC_DIR, 'cli.js')
    const srcCore = join(UNPACKED_SRC_DIR, 'core')
    const srcUi = join(UNPACKED_SRC_DIR, 'app', 'ui')
    if (existsSync(srcCli)) {
      cpSync(srcCli, join(targetSrcDir, 'cli.js'), { force: true })
    }
    if (existsSync(srcCore)) {
      cpSync(srcCore, join(targetSrcDir, 'core'), { recursive: true, force: true })
    }
    if (existsSync(srcUi)) {
      mkdirSync(join(targetSrcDir, 'app'), { recursive: true })
      cpSync(srcUi, join(targetSrcDir, 'app', 'ui'), { recursive: true, force: true })
    }
  }

  const proxyPs1Path = join(runtimeDir, 'stdio-http-proxy.ps1')
  writeFileSync(proxyPs1Path, STDIO_HTTP_PROXY_PS1.replaceAll('\n', '\r\n'), 'utf8')

  const portableExe = process.env.PORTABLE_EXECUTABLE_FILE || ''
  if (portableExe && existsSync(portableExe)) {
    writeFileSync(join(runtimeDir, 'portable-exe.txt'), portableExe + '\n', 'utf8')
  }

  return {
    runtimeDir,
    cliPath: join(targetSrcDir, 'cli.js'),
    proxyPs1Path,
  }
}

export function resolveStdioCommandSpec({
  dataDir = defaultDataDir(),
  allowSystemNode = true,
} = {}) {
  const { cliPath, proxyPs1Path } = syncPersistentStdioRuntime(dataDir)
  const nodeBin = allowSystemNode ? findSystemNodeBinary() : null
  if (nodeBin) {
    const env = {}
    if (process.env.PC_MCP_DATA_DIR || dataDir !== defaultDataDir()) {
      env.PC_MCP_DATA_DIR = dataDir
    }
    return {
      command: nodeBin,
      args: [cliPath, 'stdio'],
      env,
      mode: 'node-persistent',
    }
  }

  if (process.platform === 'win32') {
    const env = {}
    if (process.env.PC_MCP_DATA_DIR || dataDir !== defaultDataDir()) {
      env.PC_MCP_DATA_DIR = dataDir
    }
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
    env: Boolean(process.versions?.electron) ? { ELECTRON_RUN_AS_NODE: '1' } : {},
    mode: 'exec-fallback',
  }
}

function getClientTargets() {
  const home = homedir()
  const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
  return [
    {
      id: 'claude-desktop',
      name: 'Claude Desktop',
      format: 'json',
      rootKey: 'mcpServers',
      configPath: process.platform === 'darwin'
        ? join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
        : join(appData, 'Claude', 'claude_desktop_config.json'),
      detectDir: process.platform === 'darwin'
        ? join(home, 'Library', 'Application Support', 'Claude')
        : join(appData, 'Claude'),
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

export async function inspectLocalClients() {
  const targets = getClientTargets()
  const out = []
  for (const t of targets) {
    const detected = existsSync(t.configPath) || existsSync(t.detectDir)
    let configured = false
    if (existsSync(t.configPath)) {
      try {
        const raw = await readFile(t.configPath, 'utf8')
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
  const spec = resolveStdioCommandSpec({ dataDir })
  await mkdir(dirname(target.configPath), { recursive: true })

  if (target.format === 'json') {
    let doc = {}
    if (existsSync(target.configPath)) {
      try {
        doc = JSON.parse(await readFile(target.configPath, 'utf8'))
      } catch {
        throw new Error(`配置文件不是合法 JSON，为安全起见未自动覆盖：${target.configPath}`)
      }
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) doc = {}
    if (!doc[target.rootKey] || typeof doc[target.rootKey] !== 'object') {
      doc[target.rootKey] = {}
    }
    doc[target.rootKey]['pc-mcp'] = {
      command: spec.command,
      args: spec.args,
      ...(Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
    }
    await writeFile(target.configPath, JSON.stringify(doc, null, 2) + '\n', 'utf8')
    return { ok: true, clientId, configPath: target.configPath }
  }

  if (target.format === 'toml-codex') {
    let content = existsSync(target.configPath) ? await readFile(target.configPath, 'utf8') : ''
    // Strip existing [mcp_servers.pc-mcp] block if present
    content = content.replace(/\r?\n?\[mcp_servers\.(?:"pc-mcp"|pc-mcp)\][\s\S]*?(?=\r?\n\[|$)/g, '').trimEnd()
    const esc = s => String(s).replaceAll('\\', '\\\\').replaceAll('"', '\\"')
    const argsToml = spec.args.map(a => `"${esc(a)}"`).join(', ')
    let block = `\n\n[mcp_servers.pc-mcp]\ncommand = "${esc(spec.command)}"\nargs = [${argsToml}]\n`
    if (Object.keys(spec.env).length > 0) {
      const envPairs = Object.entries(spec.env).map(([k, v]) => `${k} = "${esc(v)}"`).join(', ')
      block += `env = { ${envPairs} }\n`
    }
    await writeFile(target.configPath, (content ? content + block : block.trimStart()), 'utf8')
    return { ok: true, clientId, configPath: target.configPath }
  }

  throw new Error(`Unsupported format: ${target.format}`)
}

export async function removeLocalClient(clientId) {
  const target = getClientTargets().find(t => t.id === clientId)
  if (!target || !existsSync(target.configPath)) return { ok: true, clientId }

  if (target.format === 'json') {
    const doc = JSON.parse(await readFile(target.configPath, 'utf8'))
    if (doc?.[target.rootKey]?.['pc-mcp']) {
      delete doc[target.rootKey]['pc-mcp']
      await writeFile(target.configPath, JSON.stringify(doc, null, 2) + '\n', 'utf8')
    }
    return { ok: true, clientId }
  }

  if (target.format === 'toml-codex') {
    const raw = await readFile(target.configPath, 'utf8')
    const cleaned = raw.replace(/\r?\n?\[mcp_servers\.(?:"pc-mcp"|pc-mcp)\][\s\S]*?(?=\r?\n\[|$)/g, '').trimEnd() + '\n'
    await writeFile(target.configPath, cleaned, 'utf8')
    return { ok: true, clientId }
  }

  return { ok: true, clientId }
}
