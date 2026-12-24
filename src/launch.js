import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

let electronBin = ''
try {
  electronBin = require('electron')
} catch {
  electronBin = join(
    root,
    'node_modules',
    'electron',
    'dist',
    process.platform === 'win32'
      ? 'electron.exe'
      : (process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron'),
  )
}

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

const child = spawn(electronBin, [root, ...process.argv.slice(2)], {
  cwd: root,
  env,
  detached: true,
  stdio: 'ignore',
  windowsHide: false,
})
child.on('error', err => {
  console.error(`[PC-MCP] Failed to launch Electron (${electronBin}): ${err.message}`)
  console.error('Run "pnpm install" first, or use "pnpm run serve" for headless mode.')
  process.exitCode = 1
})
child.unref()
