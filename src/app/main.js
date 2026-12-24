import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import { app, BrowserWindow, clipboard, ipcMain, Menu, nativeImage, net, screen, shell, Tray } from 'electron'
import { createPcMcpRuntime } from '../core/runtime.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(__dirname, '..', '..')
const FLYOUT_WIDTH = 392
const FLYOUT_HEIGHT = 480

if (process.platform === 'win32') {
  app.setAppUserModelId('com.alps.pcmcp')
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.exit(0)
}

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
    raw[rowStart] = 0
    for (let x = 0; x < w; x++) {
      const px = rowStart + 1 + x * 4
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

      const cx = Math.min(Math.max(x, 9), 21)
      const cy = Math.min(Math.max(y, 9), 21)
      const distBox = Math.hypot(x - cx, y - cy)
      if (x >= 2 && x <= 28 && y >= 2 && y <= 28 && distBox <= 7.2) {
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
  ihdr[8] = 8
  ihdr[9] = 6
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
        const res = spawnSync('reg', ['add', regKey, '/v', regName, '/t', 'REG_SZ', '/d', buildLaunchCommand(), '/f'], {
          windowsHide: true,
          encoding: 'utf8',
        })
        if (res.status !== 0) {
          throw new Error((res.stderr || res.stdout || '写入开机自启注册表失败').trim())
        }
      } else {
        const query = spawnSync('reg', ['query', regKey, '/v', regName], { windowsHide: true })
        if (query.status === 0) {
          const del = spawnSync('reg', ['delete', regKey, '/v', regName, '/f'], { windowsHide: true, encoding: 'utf8' })
          if (del.status !== 0) {
            throw new Error((del.stderr || del.stdout || '移除开机自启注册表失败').trim())
          }
        }
      }
    },
  }
}

let tray = null
let flyout = null
let runtime = null
let pinned = false
let isQuitting = false
let shutdownPromise = null
let lastBlurHideAt = 0
let suppressBlurUntil = 0

function computeFlyoutBounds(trayBounds, { fromTrayClick = false } = {}) {
  const hasTrayRect = Boolean(trayBounds && trayBounds.width > 0 && trayBounds.height > 0)
  const primary = screen.getPrimaryDisplay()

  let display = primary
  let anchorPoint = null
  if (hasTrayRect) {
    anchorPoint = {
      x: trayBounds.x + Math.round(trayBounds.width / 2),
      y: trayBounds.y + Math.round(trayBounds.height / 2),
    }
    display = screen.getDisplayNearestPoint(anchorPoint) || primary
  } else if (fromTrayClick) {
    anchorPoint = screen.getCursorScreenPoint()
    display = screen.getDisplayNearestPoint(anchorPoint) || primary
  }

  const area = display.workArea
  const height = Math.max(340, Math.min(FLYOUT_HEIGHT, area.height - 20))
  const width = Math.min(FLYOUT_WIDTH, area.width - 20)

  let x = anchorPoint
    ? anchorPoint.x - Math.round(width / 2)
    : area.x + area.width - width - 10

  const topGap = area.y - display.bounds.y
  const bottomGap = (display.bounds.y + display.bounds.height) - (area.y + area.height)
  const placeAtTop = hasTrayRect
    ? anchorPoint.y < area.y + Math.round(area.height / 2)
    : topGap > bottomGap && topGap >= 24

  let y = placeAtTop
    ? area.y + 10
    : area.y + area.height - height - 10

  x = Math.max(area.x + 10, Math.min(x, area.x + area.width - width - 10))
  y = Math.max(area.y + 10, Math.min(y, area.y + area.height - height - 10))
  return { x, y, width, height }
}

function showFlyout(trayBounds, { fromTrayClick = false, graceMs = 350 } = {}) {
  if (!flyout || flyout.isDestroyed()) return
  suppressBlurUntil = Math.max(suppressBlurUntil, Date.now() + graceMs)
  const rect = computeFlyoutBounds(trayBounds || tray?.getBounds(), { fromTrayClick })
  // Set bounds twice to prevent Windows mixed-DPI scale distortion on frameless windows
  flyout.setBounds(rect, false)
  flyout.setBounds(rect, false)
  flyout.show()
  flyout.focus()
}

function hideFlyout() {
  if (!flyout || flyout.isDestroyed()) return
  flyout.hide()
}

async function performShutdown() {
  if (shutdownPromise) return shutdownPromise
  isQuitting = true
  shutdownPromise = (async () => {
    try { flyout?.hide() } catch {}
    if (tray) {
      try { tray.destroy() } catch {}
      tray = null
    }
    if (runtime) {
      const current = runtime
      runtime = null
      await current.dispose().catch(() => {})
    }
  })()
  return shutdownPromise
}

async function refreshTrayState() {
  if (!tray || !runtime || isQuitting) return
  const snap = await runtime.getSnapshot()
  if (!tray || isQuitting) return

  let dot = [100, 116, 139]
  let statusLabel = '已暂停'
  if (snap.running) {
    if (snap.publicMcpUrl) {
      dot = [34, 197, 94]
      statusLabel = '公网已连通'
    } else {
      dot = [59, 130, 246]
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
      click: () => (flyout?.isVisible() ? hideFlyout() : showFlyout(tray?.getBounds())),
    },
    {
      label: snap.publicMcpUrl ? '复制公网直连地址（含 Key）' : '复制本机直连地址（含 Key）',
      click: () => clipboard.writeText(snap.connectUrl || snap.directKeyUrl || snap.publicMcpUrl || snap.localUrl),
    },
    {
      label: '复制连接密码',
      click: () => clipboard.writeText(snap.settings.accessKey),
    },
    { type: 'separator' },
    {
      label: snap.settings.enabled ? '暂停 MCP 服务' : '启动 MCP 服务',
      click: () => { void runtime?.handleAction({ action: 'toggle_enabled' }) },
    },
    {
      label: '开机自动启动',
      type: 'checkbox',
      checked: Boolean(snap.settings.autoStart),
      click: item => {
        void runtime?.handleAction({ action: 'save_settings', settings: { autoStart: item.checked } })
      },
    },
    { type: 'separator' },
    {
      label: '彻底退出 PC-MCP',
      click: async () => {
        await performShutdown()
        app.exit(0)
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
    if (Date.now() < suppressBlurUntil) return
    const tun = runtime?.tunnel?.snapshot?.()
    if (tun?.installing || tun?.installingNgrok) return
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

if (gotLock) {
  app.on('second-instance', () => {
    app.focus({ steal: true })
    showFlyout(tray?.getBounds(), { graceMs: 1100 })
  })

  app.whenReady().then(async () => {
    if (process.platform === 'darwin') app.dock?.hide()

    runtime = createPcMcpRuntime({
      // Use Chromium's net.fetch so Windows System Proxy (Clash / v2rayN / PAC / corporate certs) works out of the box!
      fetchImpl: (url, init) => net.fetch(url, init),
      isDesktopApp: true,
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
        await performShutdown()
        app.exit(0)
        return { ok: true }
      }
      if (payload?.action === 'open_external' && payload.url) {
        suppressBlurUntil = Date.now() + 800
        await shell.openExternal(String(payload.url))
        return { ok: true }
      }
      if (payload?.action === 'copy_text') {
        clipboard.writeText(String(payload.text ?? ''))
        return { ok: true }
      }
      if (payload?.action === 'tunnel_login') {
        // Keep flyout pinned while user completes browser OAuth login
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
      else if (Date.now() - lastBlurHideAt >= 200) showFlyout(bounds, { fromTrayClick: true })
    })
    tray.on('double-click', (_event, bounds) => showFlyout(bounds, { fromTrayClick: true }))

    await runtime.start()
    createFlyoutWindow()
    await refreshTrayState()

    const startHidden = process.argv.includes('--hidden') || process.argv.includes('--background')
    if (!startHidden) {
      if (flyout.webContents.isLoadingMainFrame()) {
        flyout.webContents.once('did-finish-load', () => {
          showFlyout(tray?.getBounds(), { graceMs: 800 })
        })
      } else {
        showFlyout(tray?.getBounds(), { graceMs: 800 })
      }
    }
  })

  app.on('before-quit', event => {
    if (!shutdownPromise) {
      event.preventDefault()
      void performShutdown().finally(() => {
        app.exit(0)
      })
    }
  })
}
