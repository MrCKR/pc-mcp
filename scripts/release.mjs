#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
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

const TEXT_EXTS = new Set(['.js', '.mjs', '.cjs', '.json', '.md', '.sh', '.html', '.css', '.ps1'])

async function copyNormalizedLfTree(src, dest) {
  const st = await stat(src)
  if (st.isDirectory()) {
    await mkdir(dest, { recursive: true })
    for (const entry of await readdir(src)) {
      await copyNormalizedLfTree(join(src, entry), join(dest, entry))
    }
    return
  }
  await mkdir(dirname(dest), { recursive: true })
  if (TEXT_EXTS.has(extname(src).toLowerCase())) {
    const raw = await readFile(src, 'utf8')
    const eol = extname(src).toLowerCase() === '.ps1' ? '\r\n' : '\n'
    await writeFile(dest, raw.replace(/\r?\n/g, eol), 'utf8')
  } else {
    await writeFile(dest, await readFile(src))
  }
}

async function sha256File(filePath) {
  const buf = await readFile(filePath)
  return createHash('sha256').update(buf).digest('hex')
}

const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
const version = pkg.version
const tag = `v${version}`

console.log(`=== PC-MCP One-Click Release Builder (${tag}) ===`)

if (publishFlag) {
  const dirty = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' })
  if (dirty.status !== 0 || String(dirty.stdout || '').trim()) {
    throw new Error('Git working tree has uncommitted changes. Commit your changes before running --publish.')
  }
}

// 1. Run full test suite
if (!skipTestsFlag) {
  const testFiles = (await readdir(join(ROOT, 'test')))
    .filter(f => f.endsWith('.test.mjs'))
    .map(f => join('test', f))
  run(process.execPath, ['--test', ...testFiles])
}

// 2. Generate multi-size Windows icon
const icoPath = await generateWindowsIcon()
console.log(`Generated icon: ${icoPath}`)

// 3. Clean dist/
await rm(DIST, { recursive: true, force: true })
await mkdir(DIST, { recursive: true })

// 4. Build single-file Windows portable EXE via electron-builder
const builderCli = join(ROOT, 'node_modules', 'electron-builder', 'cli.js')
if (!existsSync(builderCli)) {
  throw new Error('electron-builder is not installed. Run "pnpm install" first.')
}
run(process.execPath, [builderCli, '--win', 'portable', '--x64', '--publish', 'never'])

// 5. Build zero-dependency Headless Linux / macOS tarball (with pure LF line endings for POSIX shebangs!)
const stageBase = join(DIST, '.headless-stage')
const stagePkg = join(stageBase, 'pc-mcp')
await mkdir(stagePkg, { recursive: true })

const headlessPkg = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  license: pkg.license,
  repository: pkg.repository,
  type: 'module',
  main: 'src/cli.js',
  bin: pkg.bin,
  scripts: {
    start: 'node src/cli.js serve',
    serve: 'node src/cli.js serve',
    stdio: 'node src/cli.js stdio',
  },
  engines: pkg.engines,
}
await writeFile(join(stagePkg, 'package.json'), JSON.stringify(headlessPkg, null, 2) + '\n', 'utf8')
await copyNormalizedLfTree(join(ROOT, 'README.md'), join(stagePkg, 'README.md'))
await copyNormalizedLfTree(join(ROOT, 'install-linux.sh'), join(stagePkg, 'install-linux.sh'))
await copyNormalizedLfTree(join(ROOT, 'src', 'cli.js'), join(stagePkg, 'src', 'cli.js'))
await copyNormalizedLfTree(join(ROOT, 'src', 'core'), join(stagePkg, 'src', 'core'))
await copyNormalizedLfTree(join(ROOT, 'src', 'app', 'ui'), join(stagePkg, 'src', 'app', 'ui'))

const headlessTarName = `pc-mcp-headless-${version}.tar.gz`
const tarBin = process.platform === 'win32' && existsSync('C:\\Windows\\System32\\tar.exe')
  ? 'C:\\Windows\\System32\\tar.exe'
  : 'tar'
// Use relative paths so GNU tar on Windows never misinterprets "D:\..." as a remote SSH host!
run(tarBin, ['-czf', `dist/${headlessTarName}`, '-C', 'dist/.headless-stage', 'pc-mcp'])
await rm(stageBase, { recursive: true, force: true })

// Copy LF-normalized remote installer script to dist/
const remoteInstallerDest = join(DIST, 'install-remote.sh')
await copyNormalizedLfTree(join(ROOT, 'install-remote.sh'), remoteInstallerDest)

// 6. Collect release artifacts & write SHA256SUMS.txt
const winExeName = `PC-MCP-${version}-x64.exe`
const distEntries = await readdir(DIST)
const releaseFiles = []
for (const name of distEntries.sort()) {
  if (
    name === winExeName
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
console.log('  - SHA256SUMS.txt')

// 7. Optional one-click Git tag + GitHub Release publish (`--publish`)
if (publishFlag) {
  console.log(`\n=== Publishing ${tag} to GitHub Releases ===`)
  run('git', ['tag', '-fa', tag, '-m', `Release ${tag}`])
  run('git', ['push', 'origin', 'HEAD'])
  run('git', ['push', 'origin', tag, '--force'])

  const assetPaths = releaseFiles.map(f => join(DIST, f))
  const existingRel = spawnSync('gh', ['release', 'view', tag], { cwd: ROOT, stdio: 'ignore' })
  const notes = [
    `## PC-MCP ${tag}`,
    '',
    '### Windows 桌面托盘版（单文件免安装）',
    `- \`PC-MCP-${version}-x64.exe\`：单文件双击即用，驻留右下角托盘；配置、授权凭证与本机 \`stdio\` 运行时自动持久化在 \`%APPDATA%\\pc-mcp\\\`，任意移动 \`.exe\` 不丢配置、不断连。`,
    '',
    '### 无图形 Linux 服务器 / VPS / NAS 一键安装（零 Electron 依赖）',
    '```bash',
    `curl -fsSL https://github.com/MrCKR/pc-mcp/releases/download/${tag}/install-remote.sh | bash`,
    '```',
    '',
    '校验值见附件 `SHA256SUMS.txt`。',
  ].join('\n')

  if (existingRel.status === 0) {
    run('gh', ['release', 'upload', tag, ...assetPaths, '--clobber'])
  } else {
    run('gh', ['release', 'create', tag, ...assetPaths, '--title', `PC-MCP ${tag}`, '--notes', notes])
  }
  console.log(`\nSuccessfully published GitHub Release ${tag}!`)
}
