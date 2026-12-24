import { execFile, spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync } from 'node:fs'
import {
  appendFile,
  chmod,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { cpus, freemem, homedir, hostname, networkInterfaces, platform, release, totalmem, uptime, userInfo } from 'node:os'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { sanitizeToolInputSchema } from './schema.js'

const execFileAsync = promisify(execFile)
const MAX_INLINE_FILE_BYTES = 32 * 1024 * 1024
const STREAM_TEXT_THRESHOLD_BYTES = 12 * 1024 * 1024

const IMAGE_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
}

let cachedRgBin = undefined

function resolveRgBin() {
  if (cachedRgBin !== undefined) return cachedRgBin
  if (process.platform === 'win32') {
    const candidates = [
      join(homedir(), '.pi', 'agent', 'bin', 'rg.exe'),
      join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'rg.exe'),
    ]
    for (const c of candidates) {
      if (c && existsSync(c)) {
        cachedRgBin = c
        return cachedRgBin
      }
    }
  }
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['rg'], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 3000,
  })
  if (probe.status === 0 && probe.stdout) {
    const first = probe.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (first) {
      cachedRgBin = first
      return cachedRgBin
    }
  }
  cachedRgBin = null
  return null
}

function textResult(data) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2)
  return { isError: false, content: [{ type: 'text', text }] }
}

function errorResult(message) {
  return { isError: true, content: [{ type: 'text', text: String(message) }] }
}

function resolveAnyPath(p) {
  if (!p || typeof p !== 'string') throw new Error('Path is required.')
  const trimmed = p.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(homedir(), trimmed.slice(2).replace(/^[/\\]+/, ''))
  }
  if (process.platform === 'win32' && /^[a-zA-Z]:$/.test(trimmed)) {
    return `${trimmed}\\`
  }
  return resolve(trimmed)
}

function globToRegExp(glob) {
  let out = '^'
  const str = String(glob || '*').replaceAll('\\', '/')
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (ch === '*') {
      if (str[i + 1] === '*') {
        if (str[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        } else {
          out += '.*'
          i++
        }
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if (ch === '{') {
      const close = str.indexOf('}', i + 1)
      if (close > i + 1) {
        const alts = str.slice(i + 1, close).split(',').map(s => s.replace(/[.+^$()|[\]\\]/g, '\\$&'))
        out += `(?:${alts.join('|')})`
        i = close
      } else {
        out += '\\{'
      }
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      out += '\\' + ch
    } else {
      out += ch
    }
  }
  out += '$'
  return new RegExp(out, 'i')
}

function decodeTextBufferWithMeta(buf) {
  if (buf.length >= 4 && buf[0] === 0xFF && buf[1] === 0xFE && buf[2] === 0x00 && buf[3] === 0x00) {
    return { text: buf.toString('utf8'), encoding: 'binary' }
  }
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf16le-bom' }
  }
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    return { text: new TextDecoder('utf-16be').decode(buf.subarray(2)), encoding: 'utf16be-bom' }
  }
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf8-bom' }
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf8' }
  } catch {
    if (process.platform === 'win32') {
      try {
        return { text: new TextDecoder('gb18030').decode(buf), encoding: 'gb18030' }
      } catch {}
    }
    return { text: buf.toString('utf8'), encoding: 'utf8' }
  }
}

function decodeTextBuffer(buf) {
  return decodeTextBufferWithMeta(buf).text
}

function encodeTextWithMeta(text, encoding) {
  if (encoding === 'utf8-bom') {
    return Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text, 'utf8')])
  }
  if (encoding === 'utf16le-bom') {
    return Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, 'utf16le')])
  }
  if (encoding === 'utf16be-bom') {
    const le = Buffer.from(text, 'utf16le')
    for (let i = 0; i + 1 < le.length; i += 2) {
      const tmp = le[i]
      le[i] = le[i + 1]
      le[i + 1] = tmp
    }
    return Buffer.concat([Buffer.from([0xFE, 0xFF]), le])
  }
  return Buffer.from(text, 'utf8')
}

function isLikelyBinary(buf) {
  if (buf.length >= 4 && buf[0] === 0xFF && buf[1] === 0xFE && buf[2] === 0x00 && buf[3] === 0x00) {
    return true
  }
  if (buf.length >= 2 && ((buf[0] === 0xFF && buf[1] === 0xFE) || (buf[0] === 0xFE && buf[1] === 0xFF))) {
    return false
  }
  const checkLen = Math.min(buf.length, 8192)
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

async function streamFileSha256(filePath) {
  return new Promise((res, rej) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', rej)
    stream.on('end', () => res(hash.digest('hex')))
  })
}

async function readLargeTextFileLines(filePath, startLine, limit) {
  const stream = createReadStream(filePath, { encoding: 'utf8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  const collected = []
  let lineNo = 0
  const maxCollect = limit <= 0 ? 5000 : limit
  try {
    for await (const line of rl) {
      lineNo += 1
      if (lineNo >= startLine && collected.length < maxCollect) {
        collected.push(`${lineNo}: ${line}`)
      }
      if (limit > 0 && lineNo >= startLine + maxCollect && lineNo >= 10000) {
        // Continue counting only if small; for massive files avoid scanning billions of lines unnecessarily
        rl.close()
        stream.destroy()
        return { slice: collected, totalLabel: `${lineNo}+` }
      }
    }
  } finally {
    try { rl.close() } catch {}
    try { stream.destroy() } catch {}
  }
  return { slice: collected, totalLabel: String(lineNo) }
}

async function getLogicalDrivesAsync() {
  if (process.platform !== 'win32') {
    try {
      const { stdout } = await execFileAsync('df', ['-Pk'], { encoding: 'utf8', timeout: 4000 })
      const lines = String(stdout || '').trim().split(/\r?\n/).slice(1)
      const out = []
      for (const line of lines) {
        const parts = line.trim().split(/\s+/)
        if (parts.length < 6) continue
        const fsName = parts[0]
        const usedKb = parts[2]
        const availKb = parts[3]
        const mount = parts.slice(5).join(' ')
        if (/^(tmpfs|devtmpfs|squashfs|udev|efivarfs)$/i.test(fsName) && mount !== '/') continue
        out.push({
          mount,
          filesystem: fsName,
          used_gb: Number((Number(usedKb) / 1048576).toFixed(2)),
          free_gb: Number((Number(availKb) / 1048576).toFixed(2)),
        })
      }
      return out.length > 0 ? out : [{ mount: '/' }]
    } catch {
      return [{ mount: '/' }]
    }
  }
  try {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      'try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}; Get-PSDrive -PSProvider FileSystem | Select-Object Name,Root,@{N="UsedGB";E={[math]::Round($_.Used/1GB,2)}},@{N="FreeGB";E={[math]::Round($_.Free/1GB,2)}} | ConvertTo-Json -Compress',
    ], { windowsHide: true, encoding: 'utf8', timeout: 5000 })
    const parsed = JSON.parse(stdout)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    return []
  }
}

export function isGuiAutomationSupported(platformName = process.platform) {
  return platformName === 'win32'
}

export const GUI_ONLY_TOOL_NAMES = new Set([
  'screen_capture',
  'window_app',
  'gui_action',
  'clipboard',
])

export const CORE_TOOL_DEFINITIONS = [
  {
    name: 'pc_info',
    description: 'Inspect this PC or manage running processes: hardware/OS summary, logical drives & free space, LAN IPs, running process list, or terminate a process by PID/name.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['summary', 'processes', 'kill_process'],
          description: 'Action to execute (default: summary).',
        },
        filter: { type: 'string', description: 'Optional process name or window title substring filter when action="processes".' },
        pid: { type: 'integer', description: 'Target process PID when action="kill_process".' },
        process_name: { type: 'string', description: 'Target process executable name (e.g. "notepad.exe") when action="kill_process".' },
      },
    },
  },
  {
    name: 'fs_read',
    description: 'Read any file on this PC without path restrictions. Text files return line-numbered UTF-8 text (pass limit=0 to read the entire file). Image files (.png/.jpg/.webp/.gif/.bmp) return native multimodal image blocks.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path to the file (supports absolute paths across all drives and ~).' },
        offset: { type: 'integer', description: '1-based start line for text files (default: 1).' },
        limit: { type: 'integer', description: 'Max lines to return (default: 2000; pass 0 for unlimited).' },
        encoding: { type: 'string', enum: ['auto', 'utf8', 'base64'], description: 'Read mode (default: auto).' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'fs_write',
    description: 'Create, overwrite, or append to any file on this PC (UTF-8 text or raw binary via base64). Automatically creates parent directories.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Target file path.' },
        content: { type: 'string', description: 'Text content (or base64 string when encoding="base64").' },
        encoding: { type: 'string', enum: ['utf8', 'base64'], description: 'Content encoding (default: utf8).' },
        append: { type: 'boolean', description: 'Append instead of overwriting (default: false).' },
      },
      required: ['file_path', 'content'],
    },
  },
  {
    name: 'fs_edit',
    description: 'Perform exact string replacement(s) in any text file on this PC while preserving original CRLF/LF line endings and BOM.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Target file path.' },
        old_string: { type: 'string', description: 'Exact text to find (for single replacement).' },
        new_string: { type: 'string', description: 'Replacement text (for single replacement).' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence of old_string (default: false).' },
        edits: {
          type: 'array',
          description: 'Optional batch of { old_string, new_string, replace_all } edits applied sequentially.',
          items: {
            type: 'object',
            properties: {
              old_string: { type: 'string' },
              new_string: { type: 'string' },
              replace_all: { type: 'boolean' },
            },
            required: ['old_string', 'new_string'],
          },
        },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'fs_list',
    description: 'List directory contents anywhere on the PC (including drive roots like C:\\ or D:\\), with sizes, modification timestamps, and optional recursive traversal.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path to list (defaults to user home directory).' },
        recursive: { type: 'boolean', description: 'Traverse subdirectories recursively (default: false).' },
        max_depth: { type: 'integer', description: 'Maximum recursion depth (default: 3).' },
        limit: { type: 'integer', description: 'Max entries to return (default: 500).' },
      },
    },
  },
  {
    name: 'fs_ops',
    description: 'File system operations across any drive: mkdir, copy, move/rename (supports cross-drive moves), delete, or stat (with SHA-256 checksum).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['mkdir', 'copy', 'move', 'delete', 'stat'], description: 'Operation type.' },
        path: { type: 'string', description: 'Source or target path.' },
        destination: { type: 'string', description: 'Destination path (required for copy and move).' },
      },
      required: ['action', 'path'],
    },
  },
  {
    name: 'fs_search',
    description: 'Fast file name glob search or regex content grep anywhere on the PC (uses ripgrep when available with pure Node fallback).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Root directory or file to search.' },
        mode: { type: 'string', enum: ['content', 'files'], description: 'Search file contents ("content") or file names ("files"). Default: content.' },
        pattern: { type: 'string', description: 'Regex pattern (for mode="content") or glob pattern like "*.pdf" (for mode="files").' },
        include: { type: 'string', description: 'Optional file glob filter when mode="content" (e.g. "*.ts").' },
        limit: { type: 'integer', description: 'Maximum matches to return (default: 200).' },
      },
      required: ['path', 'pattern'],
    },
  },
  {
    name: 'fs_download',
    description: 'Download any HTTP/HTTPS URL directly to a local file on this PC.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'HTTP/HTTPS URL to download.' },
        save_path: { type: 'string', description: 'Destination file path on this PC.' },
      },
      required: ['url', 'save_path'],
    },
  },
  {
    name: 'shell_exec',
    description: 'Execute any PowerShell, CMD, or Bash command on this PC without sandbox restrictions. If execution exceeds wait_ms (default 25000ms), the process keeps running in the background and returns a job_id so cloud AI clients never suffer 60s HTTP timeouts.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command or script to execute.' },
        cwd: { type: 'string', description: 'Working directory (defaults to user home directory).' },
        shell: { type: 'string', enum: ['auto', 'powershell', 'pwsh', 'cmd', 'bash'], description: 'Shell interpreter (default: auto).' },
        wait_ms: { type: 'integer', description: 'Milliseconds to wait before detaching to background (0–55000, default: 25000).' },
        background: { type: 'boolean', description: 'Detach immediately and return job_id right away (default: false).' },
      },
      required: ['command'],
    },
  },
  {
    name: 'job_manage',
    description: 'Manage background shell jobs created by shell_exec: list active/finished jobs, read incremental/full output (with optional long-polling), send stdin input, or kill a job tree.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'output', 'stdin', 'kill'], description: 'Job management action.' },
        job_id: { type: 'string', description: 'Target job_id (required for output, stdin, kill).' },
        wait_ms: { type: 'integer', description: 'Wait up to N ms (0–25000) for new output when action="output" (default: 0).' },
        incremental: { type: 'boolean', description: 'Return only new output since last read (default: true). Set false for full buffer.' },
        input: { type: 'string', description: 'Text to write to process stdin (include \\n if Enter is needed) when action="stdin".' },
      },
      required: ['action'],
    },
  },
  {
    name: 'screen_capture',
    description: 'Capture a crisp live screenshot of the PC desktop (all monitors, a specific monitor, a specific application window, or a rectangular region) and return it directly as a viewable image.',
    inputSchema: {
      type: 'object',
      properties: {
        display_index: { type: 'integer', description: 'Optional monitor index (0, 1, ...). Omit to capture full desktop.' },
        window_title: { type: 'string', description: 'Optional window title substring to capture just that window.' },
        hwnd: { type: 'integer', description: 'Optional window handle (hwnd) from window_app.' },
        region: {
          type: 'object',
          description: 'Optional screen region { x, y, width, height } in physical pixels.',
          properties: {
            x: { type: 'integer' },
            y: { type: 'integer' },
            width: { type: 'integer' },
            height: { type: 'integer' },
          },
          required: ['x', 'y', 'width', 'height'],
        },
        max_width: { type: 'integer', description: 'Downscale width cap in pixels (default: 1920; pass 0 for raw resolution).' },
        save_path: { type: 'string', description: 'Optional file path to also save the PNG on disk.' },
      },
    },
  },
  {
    name: 'window_app',
    description: 'List visible desktop windows, focus/minimize/maximize/restore/close a window, or launch any desktop application, file, folder, or URL.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'focus', 'minimize', 'maximize', 'restore', 'close', 'launch'],
          description: 'Window/app operation.',
        },
        title: { type: 'string', description: 'Window title or process name substring (for focus/minimize/maximize/restore/close).' },
        hwnd: { type: 'integer', description: 'Exact window handle (hwnd) from list.' },
        target: { type: 'string', description: 'Executable path, file path, folder, or URL to open when action="launch".' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional arguments when launching an executable.' },
      },
      required: ['action'],
    },
  },
  {
    name: 'gui_action',
    description: 'Inspect the Windows UI Automation control tree (buttons, inputs, exact screen coordinates) or perform mouse clicks/drags/scrolls and keyboard Unicode typing / hotkeys.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['ui_tree', 'click', 'double_click', 'right_click', 'middle_click', 'move', 'drag', 'scroll', 'type', 'hotkey'],
          description: 'GUI action to run.',
        },
        window_title: { type: 'string', description: 'Optional target window title for ui_tree (defaults to foreground window).' },
        hwnd: { type: 'integer', description: 'Optional target window handle for ui_tree.' },
        max_items: { type: 'integer', description: 'Max UI controls returned by ui_tree (default: 120, max: 500).' },
        max_depth: { type: 'integer', description: 'Max UI tree depth for ui_tree (default: 6, max: 12).' },
        x: { type: 'integer', description: 'Target physical screen X coordinate (for mouse move/click/drag destination).' },
        y: { type: 'integer', description: 'Target physical screen Y coordinate (for mouse move/click/drag destination).' },
        from_x: { type: 'integer', description: 'Drag start physical screen X coordinate (defaults to current cursor X).' },
        from_y: { type: 'integer', description: 'Drag start physical screen Y coordinate (defaults to current cursor Y).' },
        delta: { type: 'integer', description: 'Mouse wheel delta (e.g. -360 to scroll down, 360 to scroll up).' },
        text: { type: 'string', description: 'Unicode text to type when action="type" (supports Chinese, \\n Enter, & \\t Tab).' },
        keys: { type: 'string', description: 'Key or chord like "Ctrl+C", "Ctrl+V", "Ctrl+/", "Alt+Tab", "Win+D", "Enter" when action="hotkey".' },
      },
      required: ['action'],
    },
  },
  {
    name: 'clipboard',
    description: 'Read or write the PC system clipboard (text or screenshot/copied image).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get_text', 'set_text', 'get_image'], description: 'Clipboard action.' },
        text: { type: 'string', description: 'Text to copy into clipboard when action="set_text".' },
      },
      required: ['action'],
    },
  },
].map(tool => ({
  ...tool,
  inputSchema: sanitizeToolInputSchema(tool.inputSchema),
}))

async function walkDirectory(rootDir, { recursive = false, maxDepth = 3, limit = 500 } = {}) {
  const entries = []
  async function visit(dir, depth) {
    if (entries.length >= limit) return
    let dirents
    try {
      dirents = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const d of dirents) {
      if (entries.length >= limit) break
      const full = join(dir, d.name)
      const rel = relative(rootDir, full).replaceAll('\\', '/') || d.name
      let size = null
      let mtimeMs = null
      try {
        const st = await lstat(full)
        size = st.isFile() ? st.size : null
        mtimeMs = Math.round(st.mtimeMs)
      } catch {}
      const kind = d.isDirectory() ? 'dir' : d.isSymbolicLink() ? 'symlink' : 'file'
      entries.push({ name: rel, type: kind, ...(size !== null ? { size } : {}), ...(mtimeMs ? { mtime: mtimeMs } : {}) })
      if (recursive && d.isDirectory() && depth + 1 < maxDepth && d.name !== 'node_modules' && d.name !== '.git') {
        await visit(full, depth + 1)
      }
    }
  }
  await visit(rootDir, 0)
  return entries
}

async function searchWithRipgrep({ rgBin, targetPath, mode, pattern, include, limit }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const args = mode === 'files'
      ? ['--files', '--glob', pattern, '--', targetPath]
      : ['--line-number', '--no-heading', '--color', 'never', '--smart-case', '--max-count', String(limit), ...(include ? ['--glob', include] : []), '--', pattern, targetPath]
    const child = spawn(rgBin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const collected = []
    let err = ''
    let killedEarly = false

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => { err = (err + chunk).slice(-4096) })

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    rl.on('line', line => {
      if (!line) return
      if (collected.length < limit) {
        collected.push(line)
      }
      if (collected.length >= limit && !killedEarly) {
        killedEarly = true
        try { rl.close() } catch {}
        try { child.kill() } catch {}
      }
    })

    child.on('error', rejectPromise)
    child.on('close', code => {
      if (!killedEarly && code !== 0 && code !== 1) {
        rejectPromise(new Error(err.trim() || `rg exited with code ${code}`))
        return
      }
      resolvePromise(collected.slice(0, limit))
    })
  })
}

function buildContentRegex(pattern) {
  let src = String(pattern || '')
  let flags = 'i'
  if (src.startsWith('(?i)')) {
    src = src.slice(4)
  } else if (/[A-Z]/.test(src)) {
    // Smart-case matching ripgrep --smart-case
    flags = ''
  }
  try {
    return new RegExp(src, flags)
  } catch {
    return new RegExp(src.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  }
}

async function fallbackSearch({ targetPath, mode, pattern, include, limit }) {
  const results = []
  const fileRe = mode === 'files' ? globToRegExp(pattern) : (include ? globToRegExp(include) : null)
  const contentRe = mode === 'content' ? buildContentRegex(pattern) : null

  async function walk(dir) {
    if (results.length >= limit) return
    let dirents
    try { dirents = await readdir(dir, { withFileTypes: true }) } catch { return }
    for (const d of dirents) {
      if (results.length >= limit) break
      if (d.name === '.git' || d.name === 'node_modules') continue
      const full = join(dir, d.name)
      const rel = relative(targetPath, full).replaceAll('\\', '/')
      if (d.isDirectory()) {
        await walk(full)
      } else if (d.isFile()) {
        if (mode === 'files') {
          if (fileRe.test(rel) || fileRe.test(d.name)) results.push(full)
        } else {
          if (fileRe && !fileRe.test(d.name) && !fileRe.test(rel)) continue
          try {
            const st = await stat(full)
            if (st.size > 4 * 1024 * 1024) continue
            const buf = await readFile(full)
            if (isLikelyBinary(buf)) continue
            const lines = decodeTextBuffer(buf).split(/\r?\n/)
            for (let i = 0; i < lines.length && results.length < limit; i++) {
              if (contentRe.test(lines[i])) {
                results.push(`${full}:${i + 1}:${lines[i]}`)
              }
            }
          } catch {}
        }
      }
    }
  }

  const rootStat = await stat(targetPath)
  if (rootStat.isFile()) {
    if (mode === 'files') {
      if (fileRe.test(basename(targetPath))) results.push(targetPath)
    } else if (rootStat.size <= 8 * 1024 * 1024) {
      const buf = await readFile(targetPath)
      if (!isLikelyBinary(buf)) {
        const lines = decodeTextBuffer(buf).split(/\r?\n/)
        for (let i = 0; i < lines.length && results.length < limit; i++) {
          if (contentRe.test(lines[i])) results.push(`${targetPath}:${i + 1}:${lines[i]}`)
        }
      }
    }
  } else {
    await walk(targetPath)
  }
  return results
}

function summarizeToolArgs(args) {
  if (!args || typeof args !== 'object') return ''
  const parts = []
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue
    let valStr
    if (typeof v === 'string') {
      valStr = v.length > 48 ? JSON.stringify(v.slice(0, 45) + '...') : JSON.stringify(v)
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      valStr = String(v)
    } else if (Array.isArray(v)) {
      valStr = `[${v.length}]`
    } else {
      valStr = '{...}'
    }
    parts.push(`${k}:${valStr}`)
    if (parts.join(', ').length > 130) break
  }
  return parts.join(', ').slice(0, 140)
}

export async function listAllTools({ externalHub, platformName = process.platform } = {}) {
  const guiSupported = isGuiAutomationSupported(platformName)
  const core = guiSupported
    ? CORE_TOOL_DEFINITIONS
    : CORE_TOOL_DEFINITIONS.filter(t => !GUI_ONLY_TOOL_NAMES.has(t.name))
  const seen = new Set(core.map(t => t.name))
  const ext = externalHub ? await externalHub.listTools() : []
  const extraDefs = []
  for (const e of ext) {
    if (!seen.has(e.definition.name)) {
      seen.add(e.definition.name)
      extraDefs.push(e.definition)
    }
  }
  return [...core, ...extraDefs]
}

export async function executePcTool({ name, args = {}, store, jobs, win32, externalHub, clientName = '' }) {
  const settings = store.getSettings()
  const started = Date.now()

  try {
    let result
    if (name === 'pc_info') {
      const action = args.action || 'summary'
      if (action === 'summary') {
        const nets = []
        for (const [ifName, list] of Object.entries(networkInterfaces())) {
          for (const item of list || []) {
            if (!item.internal && item.family === 'IPv4') nets.push({ interface: ifName, address: item.address })
          }
        }
        result = textResult({
          instance_name: settings.instanceName,
          hostname: hostname(),
          platform: platform(),
          release: release(),
          user: userInfo().username,
          home_dir: homedir(),
          cpu_cores: cpus().length,
          cpu_model: cpus()[0]?.model || '',
          total_ram_gb: Number((totalmem() / 1073741824).toFixed(2)),
          free_ram_gb: Number((freemem() / 1073741824).toFixed(2)),
          uptime_hours: Number((uptime() / 3600).toFixed(2)),
          ipv4: nets,
          drives: await getLogicalDrivesAsync(),
        })
      } else if (action === 'processes') {
        const rawFilter = args.filter ? String(args.filter).trim() : ''
        if (process.platform === 'win32') {
          const escaped = rawFilter.replaceAll("'", "''")
          const whereClause = escaped
            ? `| Where-Object { $_.ProcessName -match [regex]::Escape('${escaped}') -or ($_.MainWindowTitle -and $_.MainWindowTitle -match [regex]::Escape('${escaped}')) }`
            : ''
          const out = await jobs.execCommand({
            command: `$list = @(Get-Process ${whereClause} | Sort-Object WorkingSet64 -Descending | Select-Object -First 80 Id,ProcessName,@{N='MemoryMB';E={[math]::Round($_.WorkingSet64/1MB,1)}},MainWindowTitle); ConvertTo-Json -InputObject $list -Compress`,
            waitMs: 10000,
          })
          result = textResult(out.stdout?.trim() || '[]')
        } else {
          const out = await jobs.execCommand({
            command: 'ps aux',
            waitMs: 8000,
          })
          const lines = String(out.stdout || '').split(/\r?\n/).filter(Boolean)
          const header = lines[0] || ''
          const rows = rawFilter
            ? lines.slice(1).filter(l => l.toLowerCase().includes(rawFilter.toLowerCase()))
            : lines.slice(1)
          result = textResult([header, ...rows.slice(0, 80)].join('\n'))
        }
      } else if (action === 'kill_process') {
        if (args.pid) {
          if (process.platform === 'win32') {
            const res = spawnSync('taskkill', ['/PID', String(args.pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8', timeout: 5000 })
            if (res.status !== 0) throw new Error((res.stderr || res.stdout || `Failed to kill PID ${args.pid}`).trim())
          } else {
            process.kill(Number(args.pid), 'SIGKILL')
          }
          result = textResult({ killed: true, pid: args.pid })
        } else if (args.process_name) {
          const rawName = String(args.process_name).trim()
          if (!rawName) throw new Error('process_name cannot be empty.')
          if (process.platform === 'win32') {
            const target = /\.exe$/i.test(rawName) ? rawName : `${rawName}.exe`
            const res = spawnSync('taskkill', ['/IM', target, '/T', '/F'], { windowsHide: true, encoding: 'utf8', timeout: 5000 })
            if (res.status !== 0) throw new Error((res.stderr || res.stdout || `Failed to kill ${target}`).trim())
          } else {
            const res = spawnSync('pkill', ['-9', '-x', '--', rawName], { encoding: 'utf8', timeout: 5000 })
            if (res.status !== 0) throw new Error((res.stderr || `No matching process killed for "${rawName}"`).trim())
          }
          result = textResult({ killed: true, process_name: rawName })
        } else {
          throw new Error('Provide pid or process_name for kill_process.')
        }
      } else {
        throw new Error(`Unknown pc_info action: ${action}`)
      }
    } else if (name === 'fs_read') {
      const target = resolveAnyPath(args.file_path)
      const st = await stat(target)
      if (st.isDirectory()) throw new Error(`"${target}" is a directory. Use fs_list instead.`)
      const ext = extname(target).toLowerCase()

      if (args.encoding === 'base64') {
        if (st.size > MAX_INLINE_FILE_BYTES) {
          throw new Error(`File exceeds 32 MB inline base64 limit (${st.size} bytes).`)
        }
        const buf = await readFile(target)
        result = textResult({ file_path: target, size: buf.length, base64: buf.toString('base64') })
      } else if (IMAGE_MIMES[ext] && args.encoding !== 'utf8') {
        if (st.size > MAX_INLINE_FILE_BYTES) {
          throw new Error(`Image exceeds 32 MB inline limit (${st.size} bytes).`)
        }
        const buf = await readFile(target)
        result = {
          isError: false,
          content: [
            { type: 'text', text: JSON.stringify({ file_path: target, mime_type: IMAGE_MIMES[ext], size_bytes: buf.length }) },
            { type: 'image', mimeType: IMAGE_MIMES[ext], data: buf.toString('base64') },
          ],
        }
      } else {
        // Peek first 8 KB to check binary without loading multi-GB files into memory!
        const fh = await open(target, 'r')
        const sample = Buffer.alloc(Math.min(8192, st.size))
        try {
          if (sample.length > 0) await fh.read(sample, 0, sample.length, 0)
        } finally {
          await fh.close()
        }

        if (isLikelyBinary(sample) && args.encoding !== 'utf8') {
          const hash = st.size <= 256 * 1024 * 1024 ? await streamFileSha256(target) : null
          result = textResult({
            file_path: target,
            binary: true,
            size_bytes: st.size,
            ...(hash ? { sha256: hash } : {}),
            note: 'Binary file detected. Pass encoding="base64" (for files <= 32 MB) to retrieve raw bytes.',
          })
        } else if (st.size > STREAM_TEXT_THRESHOLD_BYTES) {
          const startLine = Math.max(1, Number(args.offset) || 1)
          const rawLimit = args.limit === undefined ? 2000 : Number(args.limit)
          const { slice, totalLabel } = await readLargeTextFileLines(target, startLine, rawLimit)
          const endLine = startLine + Math.max(0, slice.length - 1)
          const header = `[${target} — lines ${startLine}..${endLine} of ${totalLabel}]`
          result = textResult(`${header}\n${slice.join('\n')}`)
        } else {
          const buf = await readFile(target)
          const text = decodeTextBuffer(buf)
          const lines = text.split(/\r?\n/)
          const startLine = Math.max(1, Number(args.offset) || 1)
          const rawLimit = args.limit === undefined ? 2000 : Number(args.limit)
          const slice = rawLimit <= 0
            ? lines.slice(startLine - 1)
            : lines.slice(startLine - 1, startLine - 1 + rawLimit)
          const numbered = slice.map((line, idx) => `${startLine + idx}: ${line}`).join('\n')
          const header = `[${target} — lines ${startLine}..${startLine + Math.max(0, slice.length - 1)} of ${lines.length}]`
          result = textResult(`${header}\n${numbered}`)
        }
      }
    } else if (name === 'fs_write') {
      const target = resolveAnyPath(args.file_path)
      await mkdir(dirname(target), { recursive: true })
      const payload = args.encoding === 'base64'
        ? Buffer.from(String(args.content ?? ''), 'base64')
        : Buffer.from(String(args.content ?? ''), 'utf8')
      if (args.append) {
        await appendFile(target, payload)
      } else {
        await writeFile(target, payload)
      }
      result = textResult({ ok: true, file_path: target, bytes_written: payload.length, append: Boolean(args.append) })
    } else if (name === 'fs_edit') {
      const target = resolveAnyPath(args.file_path)
      const st = await stat(target)
      if (st.size > MAX_INLINE_FILE_BYTES) {
        throw new Error(`File is too large for in-memory fs_edit (${st.size} bytes > 32 MB).`)
      }
      const rawBuf = await readFile(target)
      if (isLikelyBinary(rawBuf)) {
        throw new Error(`Cannot run text fs_edit on binary file: ${target}`)
      }
      const { text: original, encoding: origEncoding } = decodeTextBufferWithMeta(rawBuf)
      if (origEncoding === 'gb18030') {
        throw new Error(`File "${target}" uses legacy GB18030/GBK encoding; convert to UTF-8 first or edit via shell_exec to avoid changing its encoding.`)
      }

      const crlfMatches = original.match(/\r\n/g)?.length || 0
      const lfMatches = (original.match(/\n/g)?.length || 0) - crlfMatches
      const usesCrlf = crlfMatches > 0 && crlfMatches >= lfMatches

      const normalizeLf = s => String(s).replaceAll('\r\n', '\n')
      let working = normalizeLf(original)

      const editList = Array.isArray(args.edits) && args.edits.length > 0
        ? args.edits
        : [{ old_string: args.old_string, new_string: args.new_string, replace_all: args.replace_all }]

      let replacements = 0
      for (const item of editList) {
        if (typeof item?.old_string !== 'string' || typeof item?.new_string !== 'string') {
          throw new Error('Each edit requires old_string and new_string.')
        }
        const needle = normalizeLf(item.old_string)
        const replacement = normalizeLf(item.new_string)
        if (!needle) throw new Error('old_string cannot be empty.')
        const parts = working.split(needle)
        const count = parts.length - 1
        if (count === 0) {
          throw new Error(`old_string not found in ${target}: "${needle.slice(0, 80)}"`)
        }
        if (count > 1 && !item.replace_all) {
          throw new Error(`old_string matched ${count} times in ${target}; set replace_all=true or include more surrounding context.`)
        }
        working = item.replace_all
          ? parts.join(replacement)
          : working.replace(needle, () => replacement)
        replacements += item.replace_all ? count : 1
      }

      const finalText = usesCrlf ? working.replaceAll('\n', '\r\n') : working
      await writeFile(target, encodeTextWithMeta(finalText, origEncoding))
      result = textResult({ ok: true, file_path: target, replacements })
    } else if (name === 'fs_list') {
      const target = resolveAnyPath(args.path || homedir())
      const items = await walkDirectory(target, {
        recursive: Boolean(args.recursive),
        maxDepth: Math.max(1, Number(args.max_depth) || 3),
        limit: Math.max(1, Number(args.limit) || 500),
      })
      result = textResult({ path: target, count: items.length, items })
    } else if (name === 'fs_ops') {
      const target = resolveAnyPath(args.path)
      const act = args.action
      if (act === 'mkdir') {
        await mkdir(target, { recursive: true })
        result = textResult({ ok: true, action: 'mkdir', path: target })
      } else if (act === 'copy') {
        const dest = resolveAnyPath(args.destination)
        await mkdir(dirname(dest), { recursive: true })
        await cp(target, dest, { recursive: true, force: true })
        result = textResult({ ok: true, action: 'copy', from: target, to: dest })
      } else if (act === 'move') {
        const dest = resolveAnyPath(args.destination)
        await mkdir(dirname(dest), { recursive: true })
        try {
          await rename(target, dest)
        } catch (err) {
          if (err?.code === 'EXDEV') {
            await cp(target, dest, { recursive: true, force: true, preserveTimestamps: true })
            await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
          } else {
            throw err
          }
        }
        result = textResult({ ok: true, action: 'move', from: target, to: dest })
      } else if (act === 'delete') {
        try {
          await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
        } catch (err) {
          if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
            await chmod(target, 0o666).catch(() => {})
            await rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
          } else {
            throw err
          }
        }
        result = textResult({ ok: true, action: 'delete', path: target })
      } else if (act === 'stat') {
        const st = await lstat(target)
        let sha256 = null
        if (st.isFile() && st.size <= 256 * 1024 * 1024) {
          sha256 = await streamFileSha256(target)
        }
        result = textResult({
          path: target,
          type: st.isDirectory() ? 'dir' : st.isSymbolicLink() ? 'symlink' : 'file',
          size: st.size,
          mtime: Math.round(st.mtimeMs),
          ctime: Math.round(st.ctimeMs),
          ...(sha256 ? { sha256 } : {}),
        })
      } else {
        throw new Error(`Unknown fs_ops action: ${act}`)
      }
    } else if (name === 'fs_search') {
      const targetPath = resolveAnyPath(args.path)
      const mode = args.mode === 'files' ? 'files' : 'content'
      const limit = Math.max(1, Math.min(2000, Number(args.limit) || 200))
      const rgBin = resolveRgBin()
      let matches
      if (rgBin) {
        try {
          matches = await searchWithRipgrep({ rgBin, targetPath, mode, pattern: args.pattern, include: args.include, limit })
        } catch {
          matches = await fallbackSearch({ targetPath, mode, pattern: args.pattern, include: args.include, limit })
        }
      } else {
        matches = await fallbackSearch({ targetPath, mode, pattern: args.pattern, include: args.include, limit })
      }
      result = textResult({ path: targetPath, mode, count: matches.length, matches })
    } else if (name === 'fs_download') {
      const rawUrl = String(args.url || '').trim()
      let parsedUrl
      try {
        parsedUrl = new URL(rawUrl)
      } catch {
        throw new Error(`Invalid URL: ${rawUrl}`)
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error(`Unsupported URL protocol: ${parsedUrl.protocol} (only http/https allowed)`)
      }
      const savePath = resolveAnyPath(args.save_path)
      await mkdir(dirname(savePath), { recursive: true })
      const partPath = `${savePath}.${randomBytes(4).toString('hex')}.part`
      const ac = new AbortController()
      let stallTimer = setTimeout(() => ac.abort(new Error('Download connection timed out')), 15_000)
      let fileStream = null
      try {
        const res = await fetch(rawUrl, { signal: ac.signal, redirect: 'follow' })
        if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`)
        fileStream = createWriteStream(partPath)
        const errPromise = new Promise((_, rej) => fileStream.once('error', rej))
        const reader = res.body.getReader()
        while (true) {
          clearTimeout(stallTimer)
          stallTimer = setTimeout(() => ac.abort(new Error('Download stream stalled for 20s')), 20_000)
          const { done, value } = await Promise.race([reader.read(), errPromise])
          if (done) break
          if (value?.byteLength) {
            if (!fileStream.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
              await Promise.race([new Promise(r => fileStream.once('drain', r)), errPromise])
            }
          }
        }
        clearTimeout(stallTimer)
        await new Promise((resEnd, rejEnd) => fileStream.end(e => (e ? rejEnd(e) : resEnd())))
        fileStream = null
        await rename(partPath, savePath)
      } catch (dlErr) {
        clearTimeout(stallTimer)
        if (fileStream) { try { fileStream.destroy() } catch {} }
        await rm(partPath, { force: true }).catch(() => {})
        throw dlErr
      }
      const st = await stat(savePath)
      result = textResult({ ok: true, url: rawUrl, save_path: savePath, size_bytes: st.size })
    } else if (name === 'shell_exec') {
      const out = await jobs.execCommand({
        command: String(args.command),
        cwd: args.cwd ? resolveAnyPath(args.cwd) : undefined,
        shell: args.shell || 'auto',
        waitMs: args.wait_ms ?? settings.defaultShellWaitMs,
        background: Boolean(args.background),
      })
      result = textResult(out)
    } else if (name === 'job_manage') {
      const act = args.action
      if (act === 'list') {
        result = textResult({ jobs: jobs.listJobs() })
      } else if (act === 'output') {
        result = textResult(await jobs.readJobOutput(args.job_id, {
          incremental: args.incremental !== false,
          waitMs: args.wait_ms ?? 0,
        }))
      } else if (act === 'stdin') {
        result = textResult(jobs.writeJobInput(args.job_id, args.input))
      } else if (act === 'kill') {
        result = textResult(jobs.killJob(args.job_id))
      } else {
        throw new Error(`Unknown job_manage action: ${act}`)
      }
    } else if (name === 'screen_capture') {
      const cap = await win32.captureScreen(args)
      const { base64, ...meta } = cap
      result = {
        isError: false,
        content: [
          { type: 'text', text: JSON.stringify(meta) },
          { type: 'image', mimeType: 'image/png', data: base64 },
        ],
      }
    } else if (name === 'window_app') {
      const act = args.action
      if (act === 'list') {
        result = textResult(await win32.invoke('windows_list'))
      } else if (act === 'launch') {
        if (!args.target) throw new Error('target is required when action="launch".')
        const target = String(args.target)
        if (process.platform === 'win32') {
          const argList = Array.isArray(args.args) && args.args.length > 0
            ? `-ArgumentList @(${args.args.map(a => `'${String(a).replaceAll("'", "''")}'`).join(',')})`
            : ''
          const launchOut = await jobs.execCommand({
            command: `Start-Process -FilePath '${target.replaceAll("'", "''")}' ${argList}`,
            waitMs: 8000,
          })
          if (launchOut.status === 'failed' || (launchOut.exit_code !== null && launchOut.exit_code !== undefined && launchOut.exit_code !== 0)) {
            throw new Error((launchOut.stderr || launchOut.error || `Failed to launch "${target}"`).trim())
          }
        } else {
          await new Promise((resSpawn, rejSpawn) => {
            const child = spawn(target, args.args || [], { detached: true, stdio: 'ignore' })
            child.once('error', rejSpawn)
            child.once('spawn', () => {
              child.unref()
              resSpawn()
            })
          })
        }
        result = textResult({ ok: true, launched: target })
      } else {
        result = textResult(await win32.invoke('window_control', {
          action: act,
          title: args.title ?? null,
          hwnd: args.hwnd ?? null,
        }))
      }
    } else if (name === 'gui_action') {
      const act = args.action
      if (act === 'ui_tree') {
        result = textResult(await win32.invoke('ui_tree', {
          title: args.window_title ?? null,
          hwnd: args.hwnd ?? null,
          max_items: args.max_items ?? null,
          max_depth: args.max_depth ?? null,
        }))
      } else if (['click', 'double_click', 'right_click', 'middle_click', 'move', 'drag', 'scroll'].includes(act)) {
        result = textResult(await win32.invoke('mouse', {
          action: act,
          x: args.x ?? null,
          y: args.y ?? null,
          from_x: args.from_x ?? null,
          from_y: args.from_y ?? null,
          delta: args.delta ?? -360,
        }))
      } else if (['type', 'hotkey'].includes(act)) {
        result = textResult(await win32.invoke('keyboard', {
          action: act,
          text: args.text ?? '',
          keys: args.keys ?? '',
        }))
      } else {
        throw new Error(`Unknown gui_action: ${act}`)
      }
    } else if (name === 'clipboard') {
      const res = await win32.invoke('clipboard', {
        action: args.action,
        text: args.text ?? '',
      })
      if (args.action === 'get_image' && res.has_image) {
        result = {
          isError: false,
          content: [
            { type: 'text', text: JSON.stringify({ has_image: true, width: res.width, height: res.height }) },
            { type: 'image', mimeType: 'image/png', data: res.base64 },
          ],
        }
      } else {
        result = textResult(res)
      }
    } else {
      const extOut = externalHub ? await externalHub.tryCallTool(name, args) : null
      if (!extOut) throw new Error(`Unknown tool: ${name}`)
      result = {
        isError: Boolean(extOut.isError),
        content: Array.isArray(extOut.content) ? extOut.content : [{ type: 'text', text: JSON.stringify(extOut) }],
      }
    }

    store.recordAudit({
      tool: name,
      client: clientName,
      ok: !result.isError,
      durationMs: Date.now() - started,
      summary: summarizeToolArgs(args),
    })
    return result
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    store.recordAudit({
      tool: name,
      client: clientName,
      ok: false,
      durationMs: Date.now() - started,
      summary: `ERR: ${msg}`,
    })
    return errorResult(msg)
  }
}
