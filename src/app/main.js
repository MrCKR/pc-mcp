import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { app, BrowserWindow, clipboard, ipcMain, Menu, nativeImage, screen, shell, Tray } from 'electron'
import { createPcMcpRuntime } from '../core/runtime.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(__dirname, '..', '..')
const FLYOUT_WIDTH = 392
const FLYOUT_HEIGHT = 480

// Pure-JS 32x32 RGBA PNG generator so the Windows system tray icon is always crisp without external binary assets.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buf) {
  let c = 0xFFFFFFFF
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function createTrayIconImage(dotRgb = [59, 130, 246]) {
  const w = 32
  const h = 32
  const raw = Buffer.alloc(h * (1 + w * 4))

  for (let y = 0; y < h; y++) {
    const rowStart = y * (1 + w * 4)
    raw[rowStart] = 0 // Filter type 0
    for (let x = 0; x < w; x++) {
      const px = rowStart + 1 + x * 4
      // Status indicator dot at bottom-right (cx=24.5, cy=24.5, r=6)
      const dxDot = x - 24.5
      const dyDot = y - 24.5
      const distDot = Math.hypot(dxDot, dyDot)
      if (distDot <= 5.4) {
        raw[px] = dotRgb[0]
        raw[px + 1] = dotRgb[1]
        raw[px + 2] = dotRgb[2]
        raw[px + 3] = 255
        continue
      }
      if (distDot <= 6.8) {
        raw[px] = 15
        raw[px + 1] = 19
        raw[px + 2] = 26
        raw[px + 3] = 255
        continue
      }

      // Rounded squircle body (x in 2..28, y in 2..28, radius 7)
      const cx = Math.min(Math.max(x, 9), 21)
      const cy = Math.min(Math.max(y, 9), 21)
      const distBox = Math.hypot(x - cx, y - cy)
      if (x >= 2 && x <= 28 && y >= 2 && y <= 28 && distBox <= 7.2) {
        // Draw stylized monitor/terminal glyph '>' inside
        const isMonitorFrame = (x >= 7 && x <= 23 && (y === 8 || y === 20))
          || (y >= 8 && y <= 20 && (x === 7 || x === 23))
          || (y === 23 && x >= 11 && x <= 19)
          || ((y === 21 || y === 22) && (x === 14 || x === 16))
        const isPromptGlyph = (x - 11 === y - 12 && y >= 12 && y <= 14)
          || (x - 11 === 16 - y && y >= 14 && y <= 16)
          || (y === 16 && x >= 15 && x <= 19)

        if (isMonitorFrame || isPromptGlyph) {
          raw[px] = 238
          raw[px + 1] = 244
          raw[px + 2] = 255
          raw[px + 3] = 255
        } else {
          // Subtle gradient dark blue-slate fill
          raw[px] = 25
          raw[px + 1] = 35
          raw[px + 2] = 56
          raw[px + 3] = 255
        }
      } else {
        raw[px + 3] = 0
      }
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  return nativeImage.createFromBuffer(png)
}

function createWindowsAutoStartController() {
  const regKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'
  const regName = 'PC-MCP'

  function buildLaunchCommand() {
    if (app.isPackaged) {
      const exePath = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath
      return `"${exePath}" --hidden`
    }
    const vbsPath = join(PROJECT_ROOT, 'Start-PC-MCP.vbs')
    if (existsSync(vbsPath)) {
      return `wscript.exe "${vbsPath}"`
    }
    return `"${process.execPath}" "${PROJECT_ROOT}" --hidden`
  }

  return {
    async getAutoStart() {
      if (process.platform !== 'win32') return false
      const res = spawnSync('reg', ['query', regKey, '/v', regName], { windowsHide: true, encoding: 'utf8' })
      return res.status === 0
    },
    async setAutoStart(enabled) {
      if (process.platform !== 'win32') {
        app.setLoginItemSettings({ openAtLogin: Boolean(enabled) })
        return
      }
      if (enabled) {
        spawnSync('reg', ['add', regKey, '/v', regName, '/t', 'REG_SZ', '/d', buildLaunchCommand(), '/f'], { windowsHide: true })
      } else {
        spawnSync('reg', ['delete', regKey, '/v', regName, '/f'], { windowsHide: true })
      }
    },
  }
}

let tray = null
let flyout = null
let runtime = null
let pinned = false
let isQuitting = false
let lastBlurHideAt = 0

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
}

function computeFlyoutPosition(trayBounds) {
  const anchorPoint = trayBounds && (trayBounds.x !== 0 || trayBounds.y !== 0)
    ? { x: trayBounds.x + Math.round(trayBounds.width / 2), y: trayBounds.y + Math.round(trayBounds.height / 2) }
    : screen.getCursorScreenPoint()
  const display = screen.getDisplayNearestPoint(anchorPoint) || screen.getPrimaryDisplay()
  const area = display.workArea

  let x = anchorPoint.x - Math.round(FLYOUT_WIDTH / 2)
  let y = area.y + area.height - FLYOUT_HEIGHT - 10

  // If taskbar is at the top of the screen
  if (area.y > display.bounds.y) {
    y = area.y + 10
  }

  x = Math.max(area.x + 10, Math.min(x, area.x + area.width - FLYOUT_WIDTH - 10))
  y = Math.max(area.y + 10, Math.min(y, area.y + area.height - FLYOUT_HEIGHT - 10))
  return { x, y }
}

function showFlyout(trayBounds) {
  if (!flyout || flyout.isDestroyed()) return
  const pos = computeFlyoutPosition(trayBounds || tray?.getBounds())
  flyout.setPosition(pos.x, pos.y, false)
  flyout.show()
  flyout.focus()
}

function hideFlyout() {
  if (!flyout || flyout.isDestroyed()) return
  flyout.hide()
}

function toggleFlyout() {
  if (!flyout || flyout.isDestroyed()) return
  if (flyout.isVisible()) {
    hideFlyout()
    return
  }
  // Prevent clicking tray icon from immediately reopening right after blur auto-hid it.
  if (Date.now() - lastBlurHideAt < 200) return
  showFlyout(tray?.getBounds())
}

async function refreshTrayState() {
  if (!tray || !runtime) return
  const snap = await runtime.getSnapshot()
  let dot = [100, 116, 139] // gray when stopped
  let statusLabel = '已暂停'
  if (snap.running) {
    if (snap.publicMcpUrl && (snap.settings.tunnelMode === 'none' || snap.tunnel.status === 'running')) {
      dot = [34, 197, 94] // green when public ready
      statusLabel = '公网已连通'
    } else {
      dot = [59, 130, 246] // blue when local active
      statusLabel = '本机运行中'
    }
  }
  tray.setImage(createTrayIconImage(dot))
  tray.setToolTip(`PC-MCP · ${snap.settings.instanceName} (${statusLabel})`)

  const menu = Menu.buildFromTemplate([
    {
      label: `PC-MCP · ${snap.settings.instanceName} (${statusLabel})`,
      enabled: false,
    },
    { type: 'separator' },
    {
      label: flyout?.isVisible() ? '隐藏面板' : '打开配置面板',
      click: () => (flyout?.isVisible() ? hideFlyout() : showFlyout()),
    },
    {
      label: snap.publicMcpUrl ? '复制公网 MCP 地址' : '复制本机 MCP 地址',
      click: () => clipboard.writeText(snap.publicMcpUrl || snap.localUrl),
    },
    {
      label: '复制连接密码',
      click: () => clipboard.writeText(snap.settings.accessKey),
    },
    { type: 'separator' },
    {
      label: snap.settings.enabled ? '暂停 MCP 服务' : '启动 MCP 服务',
      click: () => { void runtime.handleAction({ action: 'toggle_enabled' }) },
    },
    {
      label: '开机自动启动',
      type: 'checkbox',
      checked: Boolean(snap.settings.autoStart),
      click: item => {
        void runtime.handleAction({ action: 'save_settings', settings: { autoStart: item.checked } })
      },
    },
    { type: 'separator' },
    {
      label: '彻底退出 PC-MCP',
      click: async () => {
        isQuitting = true
        await runtime?.dispose()
        app.quit()
      },
    },
  ])
  tray.setContextMenu(menu)

  if (flyout && !flyout.isDestroyed()) {
    flyout.webContents.send('pcmcp:state', { ...snap, pinned })
  }
}

function createFlyoutWindow() {
  flyout = new BrowserWindow({
    width: FLYOUT_WIDTH,
    height: FLYOUT_HEIGHT,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#0c0c0e',
    icon: createTrayIconImage([34, 197, 94]),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })

  flyout.setMenuBarVisibility(false)
  flyout.loadFile(join(__dirname, 'ui', 'index.html'))

  flyout.on('blur', () => {
    if (!pinned && flyout?.isVisible()) {
      lastBlurHideAt = Date.now()
      flyout.hide()
    }
  })

  flyout.on('close', event => {
    if (!isQuitting) {
      event.preventDefault()
      flyout.hide()
    }
  })
}

app.on('second-instance', () => {
  showFlyout()
})

app.whenReady().then(async () => {
  if (process.platform === 'darwin') app.dock?.hide()

  runtime = createPcMcpRuntime({
    autoStartController: createWindowsAutoStartController(),
    onStateChange: () => { void refreshTrayState() },
  })

  ipcMain.handle('pcmcp:action', async (_event, payload) => {
    if (payload?.action === 'set_pinned') {
      pinned = Boolean(payload.pinned)
      const snap = await runtime.getSnapshot()
      return { ...snap, pinned }
    }
    if (payload?.action === 'hide_window') {
      hideFlyout()
      return { ok: true }
    }
    if (payload?.action === 'quit_app') {
      isQuitting = true
      await runtime.dispose()
      app.quit()
      return { ok: true }
    }
    if (payload?.action === 'open_external' && payload.url) {
      await shell.openExternal(String(payload.url))
      return { ok: true }
    }
    if (payload?.action === 'copy_text') {
      clipboard.writeText(String(payload.text ?? ''))
      return { ok: true }
    }
    if (payload?.action === 'tunnel_login') {
      // Pin automatically during browser login so the flyout doesn't auto-hide when browser opens!
      pinned = true
    }
    const res = await runtime.handleAction(payload)
    if (res?.loginInfo?.loginUrl) {
      await shell.openExternal(res.loginInfo.loginUrl).catch(() => {})
    }
    void refreshTrayState()
    return { ...res, pinned }
  })

  tray = new Tray(createTrayIconImage([59, 130, 246]))
  tray.on('click', (_event, bounds) => {
    if (flyout?.isVisible()) hideFlyout()
    else if (Date.now() - lastBlurHideAt >= 200) showFlyout(bounds)
  })
  tray.on('double-click', (_event, bounds) => showFlyout(bounds))

  createFlyoutWindow()
  await runtime.start()
  await refreshTrayState()

  const startHidden = process.argv.includes('--hidden') || process.argv.includes('--background')
  if (!startHidden) {
    flyout.webContents.once('did-finish-load', () => {
      showFlyout(tray.getBounds())
    })
  }
})

app.on('before-quit', () => {
  isQuitting = true
})
