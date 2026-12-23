import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const RAW_CLI_ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'cli.js')
const CLI_ENTRY = RAW_CLI_ENTRY.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')

export function resolveStdioCommandSpec() {
  // When running inside packaged Electron, process.execPath is PC-MCP.exe and ELECTRON_RUN_AS_NODE=1 turns it into Node.
  const isElectronBinary = Boolean(process.versions?.electron) && !/node(\.exe)?$/i.test(process.execPath)
  if (isElectronBinary) {
    return {
      command: process.execPath,
      args: [CLI_ENTRY, 'stdio'],
      env: { ELECTRON_RUN_AS_NODE: '1' },
    }
  }
  return {
    command: process.execPath,
    args: [CLI_ENTRY, 'stdio'],
    env: {},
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

export function buildGenericMcpJsonSnippet() {
  const spec = resolveStdioCommandSpec()
  const entry = {
    command: spec.command,
    args: spec.args,
    ...(Object.keys(spec.env).length > 0 ? { env: spec.env } : {}),
  }
  return JSON.stringify({ mcpServers: { 'pc-mcp': entry } }, null, 2)
}

export async function injectLocalClient(clientId) {
  const target = getClientTargets().find(t => t.id === clientId)
  if (!target) throw new Error(`未知客户端：${clientId}`)
  const spec = resolveStdioCommandSpec()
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
