import { randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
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
        args: ['/d', '/s', '/c', `chcp 65001 >nul & ${command}`],
      }
    }
    if (kind === 'bash') {
      return { file: 'bash', args: ['-lc', command] }
    }
    const bin = kind === 'powershell' ? 'powershell.exe' : resolvePowerShellBin()
    const prelude = '[Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; '
    return {
      file: bin,
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', prelude + command],
    }
  }
  if (kind === 'pwsh') {
    return { file: 'pwsh', args: ['-NoLogo', '-NoProfile', '-Command', command] }
  }
  const shBin = existsSync('/bin/bash') ? '/bin/bash' : (process.env.SHELL || '/bin/sh')
  const shFlag = shBin.endsWith('/sh') ? '-c' : '-lc'
  return { file: shBin, args: [shFlag, command] }
}

function killProcessTree(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try { process.kill(pid, 'SIGKILL') } catch {}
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
    const workdir = cwd && existsSync(cwd) ? cwd : homedir()
    const spec = buildShellSpawn(command, shell)
    const id = `job_${randomBytes(5).toString('hex')}`

    const child = spawn(spec.file, spec.args, {
      cwd: workdir,
      env: { ...process.env, ...env },
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const waiters = new Set()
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
      stdoutCursor: 0,
      stderrCursor: 0,
      startedAt: Date.now(),
      endedAt: null,
      child,
      waiters,
    }

    const notify = () => {
      for (const fn of [...waiters]) fn()
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')

    child.stdout?.on('data', chunk => {
      job.stdout += chunk
      if (job.stdout.length > MAX_STREAM_CHARS) {
        const drop = job.stdout.length - MAX_STREAM_CHARS
        job.stdout = job.stdout.slice(drop)
      }
      notify()
    })

    child.stderr?.on('data', chunk => {
      job.stderr += chunk
      if (job.stderr.length > MAX_STREAM_CHARS) {
        const drop = job.stderr.length - MAX_STREAM_CHARS
        job.stderr = job.stderr.slice(drop)
      }
      notify()
    })

    child.on('error', err => {
      job.error = err.message
      if (job.status === 'running') {
        job.status = 'failed'
        job.endedAt = Date.now()
      }
      pruneFinished()
      notify()
    })

    child.on('close', (code, sig) => {
      job.exitCode = code
      job.signal = sig
      if (job.status === 'running') {
        job.status = code === 0 ? 'completed' : 'failed'
      }
      job.endedAt = Date.now()
      job.child = null
      pruneFinished()
      notify()
    })

    jobs.set(id, job)
    return job
  }

  async function execCommand({ command, cwd, shell = 'auto', env = {}, waitMs = 25000, background = false }) {
    const job = startJob({ command, cwd, shell, env })
    if (background) {
      return {
        status: 'running_in_background',
        job_id: job.id,
        pid: job.pid,
        cwd: job.cwd,
        message: 'Command started in background. Use job_manage with action="output" to inspect progress.',
      }
    }

    const timeout = Math.max(200, Number(waitMs) || 25000)
    await new Promise(resolve => {
      if (job.status !== 'running') {
        resolve()
        return
      }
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
    // Completed foreground commands don't need to clutter the job list.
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
      const startOutLen = job.stdout.length
      const startErrLen = job.stderr.length
      await new Promise(resolve => {
        let timer = null
        const onUpdate = () => {
          if (job.status !== 'running' || job.stdout.length > startOutLen || job.stderr.length > startErrLen) {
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
    job.stdoutCursor = job.stdout.length
    job.stderrCursor = job.stderr.length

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
    if (job.status !== 'running' || !job.child?.stdin) {
      throw new Error(`Job ${jobId} is not running or stdin is closed.`)
    }
    job.child.stdin.write(String(input ?? ''), 'utf8')
    return { job_id: job.id, written_bytes: Buffer.byteLength(String(input ?? ''), 'utf8') }
  }

  function killJob(jobId) {
    const job = jobs.get(jobId)
    if (!job) throw new Error(`Job not found: ${jobId}`)
    if (job.status === 'running') {
      job.status = 'killed'
      job.endedAt = Date.now()
      killProcessTree(job.pid)
      try { job.child?.kill('SIGKILL') } catch {}
    }
    return { job_id: job.id, status: job.status, pid: job.pid }
  }

  function dispose() {
    for (const job of jobs.values()) {
      if (job.status === 'running') {
        job.status = 'killed'
        killProcessTree(job.pid)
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
