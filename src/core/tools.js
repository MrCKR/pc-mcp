import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import {
  appendFile,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { cpus, freemem, homedir, hostname, networkInterfaces, platform, release, totalmem, uptime, userInfo } from 'node:os'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { sanitizeToolInputSchema } from './schema.js'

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
    return resolve(homedir(), trimmed.slice(2))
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
        out += '.*'
        i++
        if (str[i + 1] === '/') i++
      } else {
        out += '[^/]*'
      }
    } else if (ch === '?') {
      out += '[^/]'
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      out += '\\' + ch
    } else {
      out += ch
    }
  }
  out += '$'
  return new RegExp(out, 'i')
}

function decodeTextBuffer(buf) {
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) {
    return buf.subarray(2).toString('utf16le')
  }
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    return buf.subarray(3).toString('utf8')
  }
  const utf8 = buf.toString('utf8')
  if (utf8.includes('\uFFFD') && process.platform === 'win32') {
    try {
      return new TextDecoder('gb18030').decode(buf)
    } catch {
      return utf8
    }
  }
  return utf8
}

function isLikelyBinary(buf) {
  if (buf.length >= 2 && ((buf[0] === 0xFF && buf[1] === 0xFE) || (buf[0] === 0xFE && buf[1] === 0xFF))) {
    return false
  }
  const checkLen = Math.min(buf.length, 8192)
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

function getLogicalDrives() {
  if (process.platform !== 'win32') {
    const probe = spawnSync('df', ['-Pk'], { encoding: 'utf8', timeout: 4000 })
    if (probe.status !== 0 || !probe.stdout) return [{ mount: '/' }]
    const lines = probe.stdout.trim().split(/\r?\n/).slice(1)
    const out = []
    for (const line of lines) {
      const parts = line.trim().split(/\s+/)
      if (parts.length < 6) continue
      const [fsName, , usedKb, availKb, , mount] = parts
      if (/^(tmpfs|devtmpfs|squashfs|udev|efivarfs)$/i.test(fsName) && mount !== '/') continue
      out.push({
        mount,
        filesystem: fsName,
        used_gb: Number((Number(usedKb) / 1048576).toFixed(2)),
        free_gb: Number((Number(availKb) / 1048576).toFixed(2)),
      })
    }
    return out.length > 0 ? out : [{ mount: '/' }]
  }
  const probe = spawnSync('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    'Get-PSDrive -PSProvider FileSystem | Select-Object Name,Root,Used,Free | ConvertTo-Json -Compress',
  ], { windowsHide: true, encoding: 'utf8', timeout: 5000 })
  if (probe.status !== 0 || !probe.stdout) return []
  try {
    const parsed = JSON.parse(probe.stdout.trim())
    const arr = Array.isArray(parsed) ? parsed : [parsed]
    return arr.map(d => ({
      drive: d.Root || `${d.Name}:\\`,
      used_gb: d.Used != null ? Number((d.Used / 1073741824).toFixed(2)) : null,
      free_gb: d.Free != null ? Number((d.Free / 1073741824).toFixed(2)) : null,
    }))
  } catch {
    return []
  }
}

const GUI_ONLY_TOOL_NAMES = new Set(['screen_capture', 'window_app', 'gui_action', 'clipboard'])

export function isGuiAutomationSupported(platformName = process.platform) {
  return platformName === 'win32'
}

export const CORE_TOOL_DEFINITIONS = [
  {
    name: 'pc_info',
    description: 'Inspect this PC (OS, hostname, user, CPU/RAM, disks, network IPs), list running processes, or terminate a process by PID/name.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['summary', 'processes', 'kill_process'], description: 'Defaults to "summary".' },
        filter: { type: 'string', description: 'Optional process name filter when action="processes".' },
        pid: { type: 'integer', description: 'Target PID when action="kill_process".' },
        process_name: { type: 'string', description: 'Target process name when action="kill_process".' },
      },
    },
  },
  {
    name: 'fs_read',
    description: 'Read any file on this PC without path restrictions. Images (.png/.jpg/.webp/.gif/.bmp) are returned natively as visual image blocks; text files support line offset/limit (set limit=0 to read the entire file); binary files return metadata or base64.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Absolute path (or ~/...) of the file to read.' },
        offset: { type: 'integer', description: '1-based start line for text files. Defaults to 1.' },
        limit: { type: 'integer', description: 'Max lines to return for text files. Defaults to 2000; pass 0 for unlimited.' },
        encoding: { type: 'string', enum: ['auto', 'utf8', 'base64'], description: 'Defaults to "auto".' },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'fs_write',
    description: 'Create, overwrite, or append to any file on any drive. Parent directories are created automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Target file path.' },
        content: { type: 'string', description: 'Text content (or base64 payload when encoding="base64").' },
        append: { type: 'boolean', description: 'Append instead of overwriting. Defaults to false.' },
        encoding: { type: 'string', enum: ['utf8', 'base64'], description: 'Defaults to "utf8".' },
      },
      required: ['file_path', 'content'],
    },
  },
  {
    name: 'fs_edit',
    description: 'Edit an existing text file by exact string replacement (single edit or multiple non-overlapping edits), preserving CRLF/LF line endings.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: { type: 'string', description: 'Path of the text file to edit.' },
        old_string: { type: 'string', description: 'Exact text to find (for single replacement).' },
        new_string: { type: 'string', description: 'Replacement text (for single replacement).' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence of old_string. Defaults to false.' },
        edits: {
          type: 'array',
          description: 'Optional batch of { old_string, new_string, replace_all } replacements applied sequentially.',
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
    description: 'List files and folders in any directory on this PC with size and timestamp metadata.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path to inspect. Defaults to user home directory.' },
        recursive: { type: 'boolean', description: 'Recurse into subdirectories. Defaults to false.' },
        max_depth: { type: 'integer', description: 'Max recursion depth when recursive=true. Defaults to 3.' },
        limit: { type: 'integer', description: 'Maximum entries to return. Defaults to 500.' },
      },
    },
  },
  {
    name: 'fs_ops',
    description: 'Perform file/directory management operations: mkdir, copy, move (rename), delete, or stat (with SHA-256 hash for files).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['mkdir', 'copy', 'move', 'delete', 'stat'], description: 'Operation to perform.' },
        path: { type: 'string', description: 'Source or target path.' },
        destination: { type: 'string', description: 'Destination path (required for copy and move).' },
      },
      required: ['action', 'path'],
    },
  },
  {
    name: 'fs_search',
    description: 'Fast search across any directory or drive: mode="content" searches file contents by regex (using ripgrep when available); mode="files" matches file names/paths by glob.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['content', 'files'], description: 'Defaults to "content".' },
        path: { type: 'string', description: 'Directory or file to search in.' },
        pattern: { type: 'string', description: 'Regex pattern (for content) or glob pattern like "**/*.ts" (for files).' },
        include: { type: 'string', description: 'Optional file glob filter for content search (e.g. "*.js").' },
        limit: { type: 'integer', description: 'Max matches to return. Defaults to 200.' },
      },
      required: ['path', 'pattern'],
    },
  },
  {
    name: 'fs_download',
    description: 'Download any HTTP/HTTPS URL directly onto this PC.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'HTTP/HTTPS URL to download.' },
        save_path: { type: 'string', description: 'Local file path to save the downloaded file.' },
      },
      required: ['url', 'save_path'],
    },
  },
  {
    name: 'shell_exec',
    description: 'Execute any PowerShell, CMD, or Bash command on this PC without restrictions. Commands finishing within wait_ms return stdout/stderr directly; longer commands are NEVER killed—they seamlessly continue in the background and return a job_id for job_manage.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command line or script to execute.' },
        cwd: { type: 'string', description: 'Working directory. Defaults to user home directory.' },
        shell: { type: 'string', enum: ['auto', 'pwsh', 'powershell', 'cmd', 'bash'], description: 'Defaults to "auto" (PowerShell on Windows).' },
        wait_ms: { type: 'integer', description: 'How long to wait before detaching to background (ms). Defaults to 25000.' },
        background: { type: 'boolean', description: 'Detach immediately and return job_id right away.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'job_manage',
    description: 'Manage background commands started by shell_exec: list active/finished jobs, read incremental or full output (with optional long-poll wait_ms), send stdin, or kill a process tree.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'output', 'stdin', 'kill'], description: 'Management action.' },
        job_id: { type: 'string', description: 'Target job_id (required for output, stdin, kill).' },
        input: { type: 'string', description: 'Text to write to stdin (include trailing \\n for Enter) when action="stdin".' },
        incremental: { type: 'boolean', description: 'Only return new output since last read when action="output". Defaults to true.' },
        wait_ms: { type: 'integer', description: 'Wait up to N ms (max 25000) for new output or completion when action="output".' },
      },
      required: ['action'],
    },
  },
  {
    name: 'screen_capture',
    description: 'Capture a real-time screenshot of the entire desktop, a specific monitor, a specific window, or a pixel region, returning the visual image and physical screen coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        display_index: { type: 'integer', description: 'Optional 0-based monitor index. Omit for full desktop.' },
        window_title: { type: 'string', description: 'Optional window title/process substring to capture just that window.' },
        hwnd: { type: 'integer', description: 'Optional exact window handle (hwnd) to capture.' },
        max_width: { type: 'integer', description: 'Optional max image width (defaults to 1920; pass 0 for native unscaled resolution).' },
        save_path: { type: 'string', description: 'Optional local path to also save the PNG file.' },
      },
    },
  },
  {
    name: 'window_app',
    description: 'List visible desktop windows, focus/minimize/maximize/restore/close a window, or launch any application / open a file or URL on the desktop.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'focus', 'minimize', 'maximize', 'restore', 'close', 'launch'], description: 'Window or app action.' },
        title: { type: 'string', description: 'Window title or process name substring (for focus/minimize/maximize/restore/close).' },
        hwnd: { type: 'integer', description: 'Exact window handle (alternative to title).' },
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
        x: { type: 'integer', description: 'Target physical screen X coordinate (for mouse move/click/drag destination).' },
        y: { type: 'integer', description: 'Target physical screen Y coordinate (for mouse move/click/drag destination).' },
        from_x: { type: 'integer', description: 'Drag start physical screen X coordinate (for action="drag").' },
        from_y: { type: 'integer', description: 'Drag start physical screen Y coordinate (for action="drag").' },
        delta: { type: 'integer', description: 'Mouse wheel delta (e.g. -360 to scroll down, 360 to scroll up).' },
        text: { type: 'string', description: 'Unicode text to type when action="type" (supports Chinese & symbols).' },
        keys: { type: 'string', description: 'Key or chord like "Ctrl+C", "Ctrl+V", "Alt+Tab", "Win+D", "Enter", "Escape" when action="hotkey".' },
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
      ? ['--files', '--glob', pattern, targetPath]
      : ['--line-number', '--no-heading', '--color', 'never', '--max-count', String(limit), ...(include ? ['--glob', include] : []), pattern, targetPath]
    const child = spawn(rgBin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (out.length < 512 * 1024) out += chunk
    })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('error', rejectPromise)
    child.on('close', code => {
      if (code !== 0 && code !== 1) {
        rejectPromise(new Error(err.trim() || `rg exited with code ${code}`))
        return
      }
      const lines = out.split(/\r?\n/).filter(Boolean).slice(0, limit)
      resolvePromise(lines)
    })
  })
}

async function fallbackSearch({ targetPath, mode, pattern, include, limit }) {
  const results = []
  const fileRe = mode === 'files' ? globToRegExp(pattern) : (include ? globToRegExp(include) : null)
  const contentRe = mode === 'content' ? new RegExp(pattern, 'i') : null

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
    const buf = await readFile(targetPath)
    const lines = decodeTextBuffer(buf).split(/\r?\n/)
    for (let i = 0; i < lines.length && results.length < limit; i++) {
      if (!contentRe || contentRe.test(lines[i])) results.push(`${targetPath}:${i + 1}:${lines[i]}`)
    }
  } else {
    await walk(targetPath)
  }
  return results
}

export async function listAllTools({ externalHub, platformName = process.platform } = {}) {
  const guiSupported = isGuiAutomationSupported(platformName)
  const core = guiSupported
    ? CORE_TOOL_DEFINITIONS
    : CORE_TOOL_DEFINITIONS.filter(t => !GUI_ONLY_TOOL_NAMES.has(t.name))
  const ext = externalHub ? await externalHub.listTools() : []
  return [
    ...core,
    ...ext.map(e => e.definition),
  ]
}

export async function executePcTool({ name, args = {}, store, jobs, win32, externalHub }) {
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
          drives: getLogicalDrives(),
        })
      } else if (action === 'processes') {
        const out = await jobs.execCommand({
          command: process.platform === 'win32'
            ? `Get-Process ${args.filter ? `-Name "*${String(args.filter).replace(/[^a-zA-Z0-9._-]/g, '')}*"` : ''} | Sort-Object WorkingSet64 -Descending | Select-Object -First 80 Id,ProcessName,@{N='MemoryMB';E={[math]::Round($_.WorkingSet64/1MB,1)}},MainWindowTitle | ConvertTo-Json -Compress`
            : 'ps aux | head -n 80',
          waitMs: 10000,
        })
        result = textResult(out.stdout || out)
      } else if (action === 'kill_process') {
        if (args.pid) {
          if (process.platform === 'win32') {
            spawnSync('taskkill', ['/PID', String(args.pid), '/T', '/F'], { windowsHide: true })
          } else {
            process.kill(Number(args.pid), 'SIGKILL')
          }
          result = textResult({ killed: true, pid: args.pid })
        } else if (args.process_name) {
          if (process.platform === 'win32') {
            const target = String(args.process_name).endsWith('.exe') ? args.process_name : `${args.process_name}.exe`
            spawnSync('taskkill', ['/IM', target, '/T', '/F'], { windowsHide: true })
          } else {
            spawnSync('pkill', ['-9', String(args.process_name)])
          }
          result = textResult({ killed: true, process_name: args.process_name })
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
      const buf = await readFile(target)

      if (args.encoding === 'base64') {
        result = textResult({ file_path: target, size: buf.length, base64: buf.toString('base64') })
      } else if (IMAGE_MIMES[ext] && args.encoding !== 'utf8') {
        result = {
          isError: false,
          content: [
            { type: 'text', text: JSON.stringify({ file_path: target, mime_type: IMAGE_MIMES[ext], size_bytes: buf.length }) },
            { type: 'image', mimeType: IMAGE_MIMES[ext], data: buf.toString('base64') },
          ],
        }
      } else if (isLikelyBinary(buf) && args.encoding !== 'utf8') {
        const hash = createHash('sha256').update(buf).digest('hex')
        result = textResult({
          file_path: target,
          binary: true,
          size_bytes: buf.length,
          sha256: hash,
          note: 'Binary file detected. Pass encoding="base64" to retrieve raw bytes.',
        })
      } else {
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
      const original = decodeTextBuffer(await readFile(target))
      const usesCrlf = original.includes('\r\n')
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
      await writeFile(target, finalText, 'utf8')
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
        await rename(target, dest)
        result = textResult({ ok: true, action: 'move', from: target, to: dest })
      } else if (act === 'delete') {
        await rm(target, { recursive: true, force: true })
        result = textResult({ ok: true, action: 'delete', path: target })
      } else if (act === 'stat') {
        const st = await lstat(target)
        let sha256 = null
        if (st.isFile() && st.size <= 256 * 1024 * 1024) {
          sha256 = createHash('sha256').update(await readFile(target)).digest('hex')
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
      const savePath = resolveAnyPath(args.save_path)
      await mkdir(dirname(savePath), { recursive: true })
      const res = await fetch(String(args.url))
      if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`)
      await pipeline(Readable.fromWeb(res.body), createWriteStream(savePath))
      const st = await stat(savePath)
      result = textResult({ ok: true, url: args.url, save_path: savePath, size_bytes: st.size })
    } else if (name === 'shell_exec') {
      const out = await jobs.execCommand({
        command: String(args.command),
        cwd: args.cwd ? resolveAnyPath(args.cwd) : homedir(),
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
          await jobs.execCommand({
            command: `Start-Process -FilePath '${target.replaceAll("'", "''")}' ${argList}`,
            waitMs: 8000,
          })
        } else {
          spawn(target, args.args || [], { detached: true, stdio: 'ignore' }).unref()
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
        }))
      } else if (['click', 'double_click', 'right_click', 'middle_click', 'move', 'drag', 'scroll'].includes(act)) {
        result = textResult(await win32.invoke('mouse', {
          action: act,
          x: args.x ?? null,
          y: args.y ?? null,
          from_x: args.from_x ?? 0,
          from_y: args.from_y ?? 0,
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
      ok: !result.isError,
      durationMs: Date.now() - started,
      summary: JSON.stringify(args).slice(0, 140),
    })
    return result
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    store.recordAudit({
      tool: name,
      ok: false,
      durationMs: Date.now() - started,
      summary: `ERR: ${msg}`,
    })
    return errorResult(msg)
  }
}
