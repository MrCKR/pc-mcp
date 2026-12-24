import { randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'

const MAX_STREAM_CHARS = 2 * 1024 * 1024
const MAX_FINISHED_JOBS = 48

let cachedPwshBin = null

function resolvePowerShellBin() {
  if (cachedPwshBin) return cachedPwshBin
  if (process.platform !== 'win32') {
    cachedPwshBin = 'pwsh'
    return cachedPwshBin
  }
  const probe = spawnSync('where', ['pwsh'], { windowsHide: true, encoding: 'utf8', timeout: 3000 })
  if (probe.status === 0 && probe.stdout) {
    const first = probe.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (first && existsSync(first)) {
      cachedPwshBin = first
      return cachedPwshBin
    }
  }
  cachedPwshBin = 'powershell.exe'
  return cachedPwshBin
}

function buildShellSpawn(command, shellType = 'auto') {
  const kind = (shellType || 'auto').toLowerCase()
  if (process.platform === 'win32') {
    if (kind === 'cmd') {
      return {
        file: process.env.ComSpec || 'cmd.exe',
        args: ['/d', '/s', '/c', `"chcp 65001 >nul & ${command}"`],
        windowsVerbatimArguments: true,
      }
    }
    if (kind === 'bash') {
      return { file: 'bash', args: ['-lc', command], windowsVerbatimArguments: false }
    }
    const bin = kind === 'powershell' ? 'powershell.exe' : resolvePowerShellBin()
    const prelude = [
      '$__enc = [System.Text.UTF8Encoding]::new($false)',
      'try { chcp 65001 >$null; [Console]::InputEncoding = $__enc; [Console]::OutputEncoding = $__enc } catch {}',
      '$OutputEncoding = $__enc',
    ].join('; ')
    return {
      file: bin,
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `${prelude}\n${command}`],
      windowsVerbatimArguments: false,
    }
  }
  if (kind === 'pwsh') {
    return { file: 'pwsh', args: ['-NoLogo', '-NoProfile', '-Command', command], windowsVerbatimArguments: false }
  }
  const shBin = existsSync('/bin/bash') ? '/bin/bash' : (process.env.SHELL || '/bin/sh')
  const shFlag = shBin.endsWith('/sh') ? '-c' : '-lc'
  return { file: shBin, args: [shFlag, command], windowsVerbatimArguments: false }
}

function killProcessTreeAsync(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    killer.on('error', () => {})
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
}

function killProcessTreeSync(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }) } catch {}
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
}

/**
 * Split-safe UTF-8 stream decoder with automatic GB18030 fallback on Windows
 * so native CP936 commands (`ipconfig`, `ping`, `tasklist`) never turn into mojibake!
 */
function createSmartChunkDecoder() {
  const fatalUtf8 = new TextDecoder('utf-8', { fatal: true })
  const looseUtf8 = new TextDecoder('utf-8')
  let gbDecoder = null
  if (process.platform === 'win32') {
    try { gbDecoder = new TextDecoder('gb18030') } catch {}
  }
  let remainder = Buffer.alloc(0)

  function countTrailingIncompleteUtf8(buf) {
    const len = buf.length
    if (len === 0) return 0
    for (let back = 1; back <= Math.min(3, len); back++) {
      const b = buf[len - back]
      if ((b & 0x80) === 0) return 0
      if ((b & 0xC0) === 0xC0) {
        const expected = (b & 0xE0) === 0xC0 ? 2 : (b & 0xF0) === 0xE0 ? 3 : (b & 0xF8) === 0xF0 ? 4 : 1
        return back < expected ? back : 0
      }
    }
    return 0
  }

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const combined = remainder.length > 0 ? Buffer.concat([remainder, buf]) : buf
      const hold = countTrailingIncompleteUtf8(combined)
      const ready = hold > 0 ? combined.subarray(0, combined.length - hold) : combined
      remainder = hold > 0 ? Buffer.from(combined.subarray(combined.length - hold)) : Buffer.alloc(0)
      if (ready.length === 0) return ''
      try {
        return fatalUtf8.decode(ready)
      } catch {
        if (gbDecoder) {
          try { return gbDecoder.decode(ready) } catch {}
        }
        return looseUtf8.decode(ready)
      }
    },
    flush() {
      if (remainder.length === 0) return ''
      const rest = remainder
      remainder = Buffer.alloc(0)
      if (gbDecoder) {
        try { return fatalUtf8.decode(rest) } catch { return gbDecoder.decode(rest) }
      }
      return looseUtf8.decode(rest)
    },
  }
}

export function createJobManager() {
  const jobs = new Map()

  function pruneFinished() {
    const finished = [...jobs.values()]
      .filter(j => j.status !== 'running')
      .sort((a, b) => (a.endedAt || 0) - (b.endedAt || 0))
    while (finished.length > MAX_FINISHED_JOBS) {
      const oldest = finished.shift()
      if (oldest) jobs.delete(oldest.id)
    }
  }

  function startJob({ command, cwd, shell = 'auto', env = {} }) {
    let workdir = homedir()
    if (cwd !== undefined && cwd !== null && String(cwd).trim() !== '') {
      const targetCwd = String(cwd)
      if (!existsSync(targetCwd)) {
        throw new Error(`Working directory does not exist: ${targetCwd}`)
      }
      const st = statSync(targetCwd)
      if (!st.isDirectory()) {
        throw new Error(`Working directory path is not a directory: ${targetCwd}`)
      }
      workdir = targetCwd
    }

    const spec = buildShellSpawn(command, shell)
    const id = `job_${randomBytes(5).toString('hex')}`

    const child = spawn(spec.file, spec.args, {
      cwd: workdir,
      env: { PYTHONIOENCODING: 'utf-8', ...process.env, ...env },
      windowsHide: true,
      windowsVerbatimArguments: Boolean(spec.windowsVerbatimArguments),
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    child.stdin?.on('error', () => {})

    const waiters = new Set()
    const notify = () => {
      for (const fn of [...waiters]) fn()
    }

    const job = {
      id,
      pid: child.pid ?? null,
      command,
      shell: spec.file,
      cwd: workdir,
      status: 'running',
      exitCode: null,
      signal: null,
      error: '',
      stdout: '',
      stderr: '',
      stdoutTotal: 0,
      stderrTotal: 0,
      stdoutCursor: 0,
      stderrCursor: 0,
      startedAt: Date.now(),
      endedAt: null,
      child,
      waiters,
      notify,
    }

    const outDecoder = createSmartChunkDecoder()
    const errDecoder = createSmartChunkDecoder()

    const appendOut = text => {
      if (!text) return
      job.stdout += text
      job.stdoutTotal += text.length
      if (job.stdout.length > MAX_STREAM_CHARS) {
        const drop = job.stdout.length - MAX_STREAM_CHARS
        job.stdout = job.stdout.slice(drop)
        job.stdoutCursor = Math.max(0, job.stdoutCursor - drop)
      }
    }

    const appendErr = text => {
      if (!text) return
      job.stderr += text
      job.stderrTotal += text.length
      if (job.stderr.length > MAX_STREAM_CHARS) {
        const drop = job.stderr.length - MAX_STREAM_CHARS
        job.stderr = job.stderr.slice(drop)
        job.stderrCursor = Math.max(0, job.stderrCursor - drop)
      }
    }

    child.stdout?.on('data', chunk => {
      appendOut(outDecoder.push(chunk))
      notify()
    })

    child.stderr?.on('data', chunk => {
      appendErr(errDecoder.push(chunk))
      notify()
    })

    child.on('error', err => {
      job.error = err.message
      if (job.status === 'running') {
        job.status = 'failed'
        job.endedAt = Date.now()
      }
      job.child = null
      pruneFinished()
      notify()
    })

    child.on('close', (code, sig) => {
      appendOut(outDecoder.flush())
      appendErr(errDecoder.flush())
      job.exitCode = code
      job.signal = sig
      if (job.status === 'running') {
        job.status = code === 0 ? 'completed' : 'failed'
        job.endedAt = Date.now()
      }
      job.child = null
      pruneFinished()
      notify()
    })

    jobs.set(id, job)
    return job
  }

  async function execCommand({ command, cwd, shell = 'auto', env = {}, waitMs = 25000, background = false }) {
    const job = startJob({ command, cwd, shell, env })
    const parsedWait = Number(waitMs)
    const timeout = background ? 0 : Math.min(55000, Math.max(0, Number.isFinite(parsedWait) ? parsedWait : 25000))

    if (timeout > 0 && job.status === 'running') {
      await new Promise(resolve => {
        let timer = null
        const onUpdate = () => {
          if (job.status !== 'running') {
            clearTimeout(timer)
            job.waiters.delete(onUpdate)
            resolve()
          }
        }
        timer = setTimeout(() => {
          job.waiters.delete(onUpdate)
          resolve()
        }, timeout)
        job.waiters.add(onUpdate)
      })
    }

    if (job.status === 'running') {
      job.stdoutCursor = job.stdout.length
      job.stderrCursor = job.stderr.length
      return {
        status: 'running_in_background',
        job_id: job.id,
        pid: job.pid,
        cwd: job.cwd,
        duration_ms: Date.now() - job.startedAt,
        partial_stdout: job.stdout,
        partial_stderr: job.stderr,
        message: `Command exceeded ${timeout}ms wait window and is still running in the background (not killed). Poll with job_manage(action="output", job_id="${job.id}").`,
      }
    }

    const result = {
      status: job.status,
      job_id: job.id,
      pid: job.pid,
      cwd: job.cwd,
      exit_code: job.exitCode,
      duration_ms: (job.endedAt || Date.now()) - job.startedAt,
      stdout: job.stdout,
      stderr: job.stderr,
      ...(job.error ? { error: job.error } : {}),
    }
    jobs.delete(job.id)
    return result
  }

  function listJobs() {
    return [...jobs.values()].map(j => ({
      job_id: j.id,
      pid: j.pid,
      status: j.status,
      command: j.command.slice(0, 300),
      cwd: j.cwd,
      exit_code: j.exitCode,
      started_at: j.startedAt,
      duration_ms: (j.endedAt || Date.now()) - j.startedAt,
      stdout_length: j.stdout.length,
      stderr_length: j.stderr.length,
    }))
  }

  async function readJobOutput(jobId, { incremental = true, waitMs = 0 } = {}) {
    const job = jobs.get(jobId)
    if (!job) throw new Error(`Job not found: ${jobId}`)

    const waitBudget = Math.min(25000, Math.max(0, Number(waitMs) || 0))
    if (waitBudget > 0 && job.status === 'running') {
      const startOutTotal = job.stdoutTotal
      const startErrTotal = job.stderrTotal
      await new Promise(resolve => {
        let timer = null
        const onUpdate = () => {
          if (job.status !== 'running' || job.stdoutTotal > startOutTotal || job.stderrTotal > startErrTotal) {
            clearTimeout(timer)
            job.waiters.delete(onUpdate)
            resolve()
          }
        }
        timer = setTimeout(() => {
          job.waiters.delete(onUpdate)
          resolve()
        }, waitBudget)
        job.waiters.add(onUpdate)
      })
    }

    const stdout = incremental ? job.stdout.slice(job.stdoutCursor) : job.stdout
    const stderr = incremental ? job.stderr.slice(job.stderrCursor) : job.stderr
    if (incremental) {
      job.stdoutCursor = job.stdout.length
      job.stderrCursor = job.stderr.length
    }

    return {
      job_id: job.id,
      pid: job.pid,
      status: job.status,
      exit_code: job.exitCode,
      duration_ms: (job.endedAt || Date.now()) - job.startedAt,
      stdout,
      stderr,
      ...(job.error ? { error: job.error } : {}),
    }
  }

  function writeJobInput(jobId, input) {
    const job = jobs.get(jobId)
    if (!job) throw new Error(`Job not found: ${jobId}`)
    if (job.status !== 'running' || !job.child?.stdin?.writable || job.child.stdin.destroyed) {
      throw new Error(`Job ${jobId} is not running or stdin is closed.`)
    }
    const text = String(input ?? '')
    job.child.stdin.write(text, 'utf8')
    return { job_id: job.id, written_bytes: Buffer.byteLength(text, 'utf8') }
  }

  function killJob(jobId) {
    const job = jobs.get(jobId)
    if (!job) throw new Error(`Job not found: ${jobId}`)
    if (job.status === 'running') {
      job.status = 'killed'
      job.endedAt = Date.now()
      const proc = job.child
      job.child = null
      killProcessTreeAsync(job.pid)
      if (proc) {
        try { proc.stdin?.destroy() } catch {}
        try { proc.stdout?.destroy() } catch {}
        try { proc.stderr?.destroy() } catch {}
        try { proc.kill('SIGKILL') } catch {}
      }
      pruneFinished()
      job.notify()
    }
    return { job_id: job.id, status: job.status, pid: job.pid }
  }

  function dispose() {
    for (const job of jobs.values()) {
      if (job.status === 'running') {
        job.status = 'killed'
        killProcessTreeSync(job.pid)
        try { job.child?.stdin?.destroy() } catch {}
        try { job.child?.stdout?.destroy() } catch {}
        try { job.child?.stderr?.destroy() } catch {}
        try { job.child?.kill('SIGKILL') } catch {}
        job.notify()
      }
    }
    jobs.clear()
  }

  return {
    execCommand,
    listJobs,
    readJobOutput,
    writeJobInput,
    killJob,
    dispose,
  }
}
