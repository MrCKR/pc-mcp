import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const RAW_WORKER_FILE = join(dirname(fileURLToPath(import.meta.url)), 'win32-worker.ps1')
const WORKER_FILE = RAW_WORKER_FILE.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')

export function createWin32Bridge() {
  let child = null
  let rl = null
  let reqSeq = 0
  const pending = new Map()

  function failAll(reason) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
    pending.clear()
  }

  function ensureWorker() {
    if (process.platform !== 'win32') {
      throw new Error('Windows GUI / screen automation tools require Windows.')
    }
    if (child && !child.killed && child.stdin?.writable) return
    // `-Sta` (Single-Threaded Apartment) is required for System.Windows.Forms.Clipboard & UIAutomation!
    child = spawn('powershell.exe', [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Sta',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      WORKER_FILE,
    ], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')

    rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on('line', line => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) return
      let msg
      try {
        msg = JSON.parse(trimmed)
      } catch {
        return
      }
      const waiter = pending.get(msg.id)
      if (!waiter) return
      pending.delete(msg.id)
      clearTimeout(waiter.timer)
      if (msg.ok) waiter.resolve(msg.result)
      else waiter.reject(new Error(msg.error || 'Win32 worker call failed'))
    })

    child.on('close', code => {
      child = null
      rl = null
      failAll(`Win32 worker exited (${code ?? 'unknown'})`)
    })

    child.on('error', err => {
      child = null
      rl = null
      failAll(`Win32 worker failed: ${err.message}`)
    })
  }

  function invoke(cmd, params = {}, timeoutMs = 20000) {
    ensureWorker()
    const id = `w_${++reqSeq}`
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectPromise(new Error(`Win32 ${cmd} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer })
      child.stdin.write(JSON.stringify({ id, cmd, ...params }) + '\n', 'utf8')
    })
  }

  async function captureScreen(args = {}) {
    const res = await invoke('screen_capture', {
      display_index: args.display_index ?? null,
      hwnd: args.hwnd ?? null,
      title: args.window_title ?? null,
      region: args.region ?? null,
      max_width: args.max_width ?? 1920,
    }, 20000)

    let savedPath = ''
    if (args.save_path) {
      savedPath = resolve(String(args.save_path))
      await mkdir(dirname(savedPath), { recursive: true })
      await writeFile(savedPath, Buffer.from(res.base64, 'base64'))
    }
    return { ...res, ...(savedPath ? { saved_path: savedPath } : {}) }
  }

  function dispose() {
    failAll('Disposed')
    if (rl) {
      try { rl.close() } catch {}
      rl = null
    }
    if (child) {
      try { child.stdin?.end() } catch {}
      try { child.kill() } catch {}
      child = null
    }
  }

  return {
    invoke,
    captureScreen,
    dispose,
  }
}
