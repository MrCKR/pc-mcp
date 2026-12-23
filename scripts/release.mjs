#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateWindowsIcon } from './generate-icon.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DIST = join(ROOT, 'dist')
const publishFlag = process.argv.includes('--publish')
const skipTestsFlag = process.argv.includes('--skip-tests')

function run(cmd, args, { cwd = ROOT, env = {}, allowFail = false } = {}) {
  const cleanEnv = {
    ...process.env,
    CSC_IDENTITY_AUTO_DISCOVERY: 'false',
    NPM_TOKEN: process.env.NPM_TOKEN || '',
    ...env,
  }
  delete cleanEnv.ELECTRON_RUN_AS_NODE

  console.log(`\n> ${cmd} ${args.join(' ')}`)
  const res = spawnSync(cmd, args, {
    cwd,
    env: cleanEnv,
    stdio: 'inherit',
    shell: process.platform === 'win32' && /\.(cmd|ps1)$/i.test(cmd),
  })
  if (res.status !== 0 && !allowFail) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}`)
  }
  return res
}

async function copyNormalizedLf(src, dest) {
  await mkdir(dirname(dest), { recursive: true })
  const raw = await readFile(src, 'utf8')
  await writeFile(dest, raw.replaceAll('\r\n', '\n'), 'utf8')
}

async function sha256File(filePath) {
  const buf = await readFile(filePath)
  return createHash('sha256').update(buf).digest('hex')
}

const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
const version = pkg.version
const tag = `v${version}`

console.log(`=== PC-MCP One-Click Release Builder (${tag}) ===`)

// 1. Run test suite
if (!skipTestsFlag) {
  run(process.execPath, ['--test', 'test/pc-mcp.test.mjs'])
}

// 2. Generate multi-size Windows icon
const icoPath = await generateWindowsIcon()
console.log(`Generated icon: ${icoPath}`)

// 3. Clean dist/
await rm(DIST, { recursive: true, force: true })
await mkdir(DIST, { recursive: true })

// 4. Build Windows NSIS Setup + Portable single-file EXE via electron-builder
const builderCli = join(ROOT, 'node_modules', 'electron-builder', 'cli.js')
if (!existsSync(builderCli)) {
  throw new Error('electron-builder is not installed. Run "pnpm install" first.')
}
run(process.execPath, [builderCli, '--win', 'nsis', 'portable', '--x64', '--publish', 'never'])

// 5. Build zero-dependency Headless Linux / macOS tarball (with pure LF line endings for POSIX shebangs!)
const stageBase = join(DIST, '.headless-stage')
const stagePkg = join(stageBase, 'pc-mcp')
await mkdir(stagePkg, { recursive: true })

await copyNormalizedLf(join(ROOT, 'package.json'), join(stagePkg, 'package.json'))
await copyNormalizedLf(join(ROOT, 'README.md'), join(stagePkg, 'README.md'))
await copyNormalizedLf(join(ROOT, 'install-linux.sh'), join(stagePkg, 'install-linux.sh'))
await copyNormalizedLf(join(ROOT, 'src', 'cli.js'), join(stagePkg, 'src', 'cli.js'))
await cp(join(ROOT, 'src', 'core'), join(stagePkg, 'src', 'core'), { recursive: true })
await cp(join(ROOT, 'src', 'app', 'ui'), join(stagePkg, 'src', 'app', 'ui'), { recursive: true })

const headlessTarName = `pc-mcp-headless-${version}.tar.gz`
const headlessTarPath = join(DIST, headlessTarName)
run('tar', ['-czf', headlessTarPath, '-C', stageBase, 'pc-mcp'])
await rm(stageBase, { recursive: true, force: true })

// Copy LF-normalized remote installer script to dist/
const remoteInstallerDest = join(DIST, 'install-remote.sh')
await copyNormalizedLf(join(ROOT, 'install-remote.sh'), remoteInstallerDest)

// 6. Collect release artifacts & write SHA256SUMS.txt
const distEntries = await readdir(DIST)
const releaseFiles = []
for (const name of distEntries.sort()) {
  if (
    (name.startsWith('PC-MCP-Setup-') && name.endsWith('.exe'))
    || (name.startsWith('PC-MCP-Portable-') && name.endsWith('.exe'))
    || name === headlessTarName
    || name === 'install-remote.sh'
  ) {
    releaseFiles.push(name)
  }
}

const checksumLines = []
console.log('\n=== Built Release Artifacts ===')
for (const name of releaseFiles) {
  const full = join(DIST, name)
  const st = await stat(full)
  const hash = await sha256File(full)
  const mb = (st.size / 1048576).toFixed(2)
  checksumLines.push(`${hash}  ${name}`)
  console.log(`  - ${name} (${mb} MB)`)
}

const sumsPath = join(DIST, 'SHA256SUMS.txt')
await writeFile(sumsPath, checksumLines.join('\n') + '\n', 'utf8')
releaseFiles.push('SHA256SUMS.txt')
console.log(`  - SHA256SUMS.txt`)

// 7. Optional one-click Git tag + GitHub Release publish (`--publish`)
if (publishFlag) {
  console.log(`\n=== Publishing ${tag} to GitHub Releases ===`)
  const tagCheck = spawnSync('git', ['rev-parse', tag], { cwd: ROOT, stdio: 'ignore' })
  if (tagCheck.status !== 0) {
    run('git', ['tag', '-a', tag, '-m', `Release ${tag}`])
  }
  run('git', ['push', 'origin', 'HEAD'])
  run('git', ['push', 'origin', tag])

  const assetPaths = releaseFiles.map(f => join(DIST, f))
  const existingRel = spawnSync('gh', ['release', 'view', tag], { cwd: ROOT, stdio: 'ignore' })
  if (existingRel.status === 0) {
    run('gh', ['release', 'upload', tag, ...assetPaths, '--clobber'])
  } else {
    const notes = [
      `## PC-MCP ${tag}`,
      '',
      '### Windows 桌面托盘版（右下角小窗口应用）',
      `- **安装版（推荐）**：\`PC-MCP-Setup-${version}-x64.exe\`（固定安装路径，支持开机自启与一键写入本机 Claude / Cursor / Windsurf / Claude Code / Codex）`,
      `- **便携单文件版**：\`PC-MCP-Portable-${version}-x64.exe\`（免安装双击即用）`,
      '',
      '### 无图形 Linux 服务器 / VPS / NAS 一键安装（零 Electron 依赖）',
      '```bash',
      `curl -fsSL https://github.com/MrCKR/pc-mcp/releases/download/${tag}/install-remote.sh | bash`,
      '```',
      '',
      '校验值见附件 `SHA256SUMS.txt`。',
    ].join('\n')
    run('gh', ['release', 'create', tag, ...assetPaths, '--title', `PC-MCP ${tag}`, '--notes', notes])
  }
  console.log(`\nSuccessfully published GitHub Release ${tag}!`)
}
