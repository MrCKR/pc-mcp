import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const RAW_WORKER_FILE = join(dirname(fileURLToPath(import.meta.url)), 'win32-worker.ps1')
const WORKER_FILE = RAW_WORKER_FILE.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2')

function expandHomePath(rawPath) {
  const trimmed = String(rawPath || '').trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(homedir(), trimmed.slice(2).replace(/^[/\\]+/, ''))
  }
  return resolve(trimmed)
}

export function createWin32Bridge() {
  let child = null
  let rl = null
  let reqSeq = 0
  let stderrTail = ''
  const pending = new Map()

  function failAll(reason) {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
    pending.clear()
  }

  function terminateWorker(reason = 'Reset') {
    failAll(reason)
    if (rl) {
      try { rl.close() } catch {}
      rl = null
    }
    if (child) {
      const current = child
      child = null
      try { current.stdin?.destroy() } catch {}
      try { current.stdout?.destroy() } catch {}
      try { current.stderr?.destroy() } catch {}
      if (process.platform === 'win32' && current.pid) {
        const killer = spawn('taskkill', ['/PID', String(current.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        killer.on('error', () => {})
      } else {
        try { current.kill('SIGKILL') } catch {}
      }
    }
  }

  function ensureWorker() {
    if (process.platform !== 'win32') {
      throw new Error('Windows GUI / screen automation tools require Windows.')
    }
    if (child && !child.killed && child.stdin?.writable && !child.stdin.destroyed) return
    stderrTail = ''
    const proc = spawn('powershell.exe', [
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
    child = proc

    proc.stdin?.on('error', () => {})
    proc.stdout?.setEncoding('utf8')
    proc.stderr?.setEncoding('utf8')
    // Always drain stderr to prevent 64 KB OS pipe deadlocks and capture startup diagnostics!
    proc.stderr?.on('data', chunk => {
      stderrTail = (stderrTail + chunk).slice(-4096)
    })

    const reader = createInterface({ input: proc.stdout, crlfDelay: Infinity })
    rl = reader
    reader.on('line', line => {
      if (child !== proc) return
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

    proc.on('close', code => {
      if (child !== proc) return
      child = null
      rl = null
      const detail = stderrTail.trim() ? `: ${stderrTail.trim().slice(-300)}` : ''
      failAll(`Win32 worker exited (${code ?? 'unknown'})${detail}`)
    })

    proc.on('error', err => {
      if (child !== proc) return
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
        // Kill & recycle wedged synchronous worker so future Win32 calls never deadlock!
        terminateWorker(`Win32 worker recycled after ${cmd} timeout`)
        rejectPromise(new Error(`Win32 ${cmd} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer })
      try {
        if (!child?.stdin?.writable || child.stdin.destroyed) {
          throw new Error('Win32 worker stdin is not writable')
        }
        child.stdin.write(JSON.stringify({ id, cmd, ...params }) + '\n', 'utf8')
      } catch (err) {
        clearTimeout(timer)
        pending.delete(id)
        rejectPromise(err)
      }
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
      savedPath = expandHomePath(args.save_path)
      await mkdir(dirname(savedPath), { recursive: true })
      await writeFile(savedPath, Buffer.from(res.base64, 'base64'))
    }
    return { ...res, ...(savedPath ? { saved_path: savedPath } : {}) }
  }

  function dispose() {
    terminateWorker('Disposed')
  }

  return {
    invoke,
    captureScreen,
    dispose,
  }
}
