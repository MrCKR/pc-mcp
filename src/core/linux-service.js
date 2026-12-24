import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const CLI_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'cli.js')
const SERVICE_NAME = 'pc-mcp.service'

function resolveServiceTarget() {
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
  if (isRoot) {
    return {
      isRoot: true,
      unitPath: `/etc/systemd/system/${SERVICE_NAME}`,
      systemctlArgs: args => args,
      journalArgs: ['journalctl', ['-u', SERVICE_NAME, '-n', '60', '--no-pager']],
    }
  }
  return {
    isRoot: false,
    unitPath: join(homedir(), '.config', 'systemd', 'user', SERVICE_NAME),
    systemctlArgs: args => ['--user', ...args],
    journalArgs: ['journalctl', ['--user', '-u', SERVICE_NAME, '-n', '60', '--no-pager']],
  }
}

function buildSystemdPath(nodePath) {
  const segments = [
    dirname(nodePath),
    join(homedir(), '.local', 'bin'),
    join(homedir(), '.pc-mcp', 'runtime'),
    ...(process.env.PATH ? process.env.PATH.split(':') : []),
    '/usr/local/sbin',
    '/usr/local/bin',
    '/usr/sbin',
    '/usr/bin',
    '/sbin',
    '/bin',
  ].filter(Boolean)
  return [...new Set(segments)].join(':')
}

export function buildSystemdUnit({ nodePath = process.execPath, cliPath = CLI_PATH, dataDir = '' } = {}) {
  const sysPath = buildSystemdPath(nodePath)
  const envLines = [
    'Environment="NODE_ENV=production"',
    `Environment="PATH=${sysPath.replaceAll('"', '\\"')}"`,
    ...(dataDir ? [`Environment="PC_MCP_DATA_DIR=${dataDir.replaceAll('"', '\\"')}"`] : []),
  ].join('\n')

  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
  const wantedBy = isRoot ? 'multi-user.target' : 'default.target'

  return `[Unit]
Description=PC-MCP Unrestricted Remote & Local MCP Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory="${homedir().replaceAll('"', '\\"')}"
ExecStart="${nodePath}" "${cliPath}" serve
Restart=always
RestartSec=3
${envLines}

[Install]
WantedBy=${wantedBy}
`
}

function runSystemctl(args) {
  const env = { ...process.env }
  if (!env.XDG_RUNTIME_DIR && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const candidate = `/run/user/${process.getuid()}`
    if (existsSync(candidate)) env.XDG_RUNTIME_DIR = candidate
  }
  const res = spawnSync('systemctl', args, { env, encoding: 'utf8', timeout: 15000 })
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
  }
}

export async function installLinuxService({ dataDir = '' } = {}) {
  if (process.platform !== 'linux') {
    throw new Error('systemd 服务安装仅适用于 Linux 系统（Windows 请在托盘面板勾选「开机自启」）。')
  }
  if (!existsSync('/run/systemd/system')) {
    throw new Error('当前环境未以 systemd 作为 PID 1 启动（例如 Docker 容器或未启用 systemd 的 WSL），请直接使用 pc-mcp serve 启动。')
  }
  const target = resolveServiceTarget()
  if (!target.isRoot) {
    try {
      spawnSync('loginctl', ['enable-linger', userInfo().username], { timeout: 5000 })
    } catch {}
  }

  await mkdir(dirname(target.unitPath), { recursive: true })
  const unitText = buildSystemdUnit({ dataDir })
  await writeFile(target.unitPath, unitText, 'utf8')

  const reload = runSystemctl(target.systemctlArgs(['daemon-reload']))
  if (!reload.ok) {
    throw new Error(`systemctl daemon-reload 失败：${reload.stderr || reload.stdout}`)
  }
  const enable = runSystemctl(target.systemctlArgs(['enable', '--now', SERVICE_NAME]))
  if (!enable.ok) {
    throw new Error(`启动 pc-mcp 服务失败：${enable.stderr || enable.stdout}`)
  }

  return {
    ok: true,
    mode: target.isRoot ? 'system' : 'user',
    unitPath: target.unitPath,
  }
}

export async function uninstallLinuxService() {
  if (process.platform !== 'linux') {
    throw new Error('systemd 服务卸载仅适用于 Linux 系统。')
  }
  const target = resolveServiceTarget()
  runSystemctl(target.systemctlArgs(['disable', '--now', SERVICE_NAME]))
  if (existsSync(target.unitPath)) {
    await rm(target.unitPath, { force: true })
  }
  runSystemctl(target.systemctlArgs(['daemon-reload']))
  return { ok: true, unitPath: target.unitPath }
}

export function restartLinuxService() {
  if (process.platform !== 'linux') throw new Error('仅支持 Linux systemd。')
  const target = resolveServiceTarget()
  const res = runSystemctl(target.systemctlArgs(['restart', SERVICE_NAME]))
  if (!res.ok) throw new Error(res.stderr || res.stdout || '重启失败')
  return { ok: true }
}

export function getLinuxServiceStatus() {
  if (process.platform !== 'linux' || !existsSync('/run/systemd/system')) {
    return { supported: false, active: false, output: '' }
  }
  const target = resolveServiceTarget()
  const active = runSystemctl(target.systemctlArgs(['is-active', SERVICE_NAME]))
  const detail = runSystemctl(target.systemctlArgs(['status', SERVICE_NAME, '--no-pager', '-n', '15']))
  return {
    supported: true,
    mode: target.isRoot ? 'system' : 'user',
    unitPath: target.unitPath,
    installed: existsSync(target.unitPath),
    active: active.stdout === 'active',
    state: active.stdout || 'inactive',
    output: detail.stdout || detail.stderr,
  }
}

export function getLinuxServiceLogs() {
  if (process.platform !== 'linux') throw new Error('仅支持 Linux systemd。')
  const target = resolveServiceTarget()
  const [cmd, args] = target.journalArgs
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 10000 })
  return res.stdout || res.stderr || ''
}
