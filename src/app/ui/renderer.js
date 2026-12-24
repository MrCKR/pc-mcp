/* global window, document, navigator, fetch */
function fallbackCopyText(text) {
  const ta = document.createElement('textarea')
  ta.value = String(text ?? '')
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  ta.style.left = '-9999px'
  document.body.appendChild(ta)
  ta.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } finally {
    document.body.removeChild(ta)
  }
  if (!ok) throw new Error('浏览器禁止剪贴板写入，请手动选中复制')
}

const IS_WEB_CONSOLE = !window.pcMcp

if (!window.pcMcp) {
  let pollInFlight = false
  const callWeb = async payload => {
    if (payload?.action === 'copy_text') {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(String(payload.text ?? ''))
      } else {
        fallbackCopyText(payload.text)
      }
      return { ok: true }
    }
    if (payload?.action === 'open_external' && payload.url) {
      window.open(String(payload.url), '_blank', 'noopener')
      return { ok: true }
    }
    const nextPayload = payload?.action === 'save_settings'
      ? { ...payload, deferRestart: true }
      : payload
    const res = await fetch('/__admin/api', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'X-PC-MCP-Admin': '1',
      },
      body: JSON.stringify(nextPayload),
    })
    if (res.status === 401) {
      window.location.href = '/__admin/login'
      return null
    }
    const data = await res.json()
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)
    return data
  }
  window.pcMcp = {
    invoke: callWeb,
    onState: cb => {
      const timer = setInterval(async () => {
        if (document.hidden || pollInFlight) return
        pollInFlight = true
        try {
          const snap = await callWeb({ action: 'status' })
          if (snap && snap.settings) cb(snap)
        } catch {} finally {
          pollInFlight = false
        }
      }, 2500)
      return () => clearInterval(timer)
    },
  }
}

const $ = id => document.getElementById(id)

let currentState = null
let previewTab = null
let manualNamedOpen = false
let activeView = 'main' // 'main' | 'settings' | 'guide'
let toastTimer = null
const dirtyFields = new Set()
const busyButtons = new WeakSet()

const MODE_NAMES = {
  quick: '临时隧道',
  named: 'Cloudflare',
  ngrok: 'ngrok',
  tailscale: 'Tailscale',
  none: '未开启',
}

function showToast(msg, isError = false) {
  const el = $('toast')
  el.textContent = msg
  el.className = isError ? 'toast err' : 'toast'
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { el.hidden = true }, isError ? 3600 : 2000)
}

async function copyToClipboard(text, toastMsg) {
  try {
    await window.pcMcp.invoke({ action: 'copy_text', text })
    if (toastMsg) showToast(toastMsg)
  } catch (err) {
    showToast(err?.message || '复制失败', true)
  }
}

async function callAction(payload, { successToast = '', clearDirtyIds = [], checkTunnelStart = false } = {}) {
  try {
    const next = await window.pcMcp.invoke(payload)
    if (next && next.settings) {
      for (const id of clearDirtyIds) dirtyFields.delete(id)
      // If Web Admin changed port on localhost/LAN, redirect cleanly to the new port!
      if (IS_WEB_CONSOLE && payload?.settings?.port && Number(payload.settings.port) !== Number(window.location.port) && window.location.port) {
        showToast(`端口已切换至 ${payload.settings.port}，正在跳转…`)
        setTimeout(() => {
          window.location.href = `${window.location.protocol}//${window.location.hostname}:${payload.settings.port}/__admin/`
        }, 350)
        return next
      }
      render(next)
      if (next.serverError) {
        showToast(next.serverError, true)
        return next
      }
      if (checkTunnelStart && next.tunnel?.status === 'error' && next.tunnel?.error) {
        showToast(next.tunnel.error, true)
        return next
      }
    }
    if (successToast) showToast(successToast)
    return next
  } catch (err) {
    showToast(err?.message || String(err), true)
    return null
  }
}

async function runButtonAction(btn, payload, opts = {}) {
  if (!btn || busyButtons.has(btn)) return null
  busyButtons.add(btn)
  const prevDisabled = btn.disabled
  btn.disabled = true
  try {
    return await callAction(payload, opts)
  } finally {
    busyButtons.delete(btn)
    btn.disabled = prevDisabled
    if (currentState) render(currentState)
  }
}

function setView(nextView) {
  activeView = nextView
  $('viewMain').hidden = activeView !== 'main'
  $('viewSettings').hidden = activeView !== 'settings'
  $('viewGuide').hidden = activeView !== 'guide'
  $('settingsBtn').classList.toggle('active', activeView === 'settings')
}

function quoteIfNeeded(token) {
  const str = String(token ?? '')
  if (!str) return '""'
  return /\s|"/.test(str) ? `"${str.replaceAll('"', '\\"')}"` : str
}

function formatExternalMcps(list = []) {
  return list.map(m => `${m.id} = ${[m.command, ...(m.args || [])].map(quoteIfNeeded).join(' ')}`).join('\n')
}

function parseExternalMcps(text, existingList = []) {
  const prevById = new Map((existingList || []).map(m => [m.id, m]))
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const out = []
  for (const line of lines) {
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const id = line.slice(0, eq).trim()
    const rhs = line.slice(eq + 1).trim()
    const parts = rhs.match(/(?:[^\s"]+|"(?:\\"|[^"])*")+/g)?.map(s => s.replace(/^"|"$/g, '').replaceAll('\\"', '"')) || []
    if (id && parts.length > 0) {
      const prev = prevById.get(id)
      out.push({
        id,
        command: parts[0],
        args: parts.slice(1),
        env: prev?.env || {},
        enabled: prev ? prev.enabled !== false : true,
        prefix: prev ? prev.prefix !== false : true,
      })
    }
  }
  return out
}

function setIfClean(id, value) {
  const el = $(id)
  if (!el || document.activeElement === el || dirtyFields.has(id)) return
  el.value = value ?? ''
}

function extractHostname(urlStr) {
  if (!urlStr) return ''
  try { return new URL(urlStr).hostname } catch { return '' }
}

function renderTabs(state) {
  const activeMode = state.settings.tunnelMode || 'none'
  if (!previewTab) previewTab = activeMode

  for (const btn of document.querySelectorAll('.seg-btn')) {
    const tab = btn.dataset.tab
    btn.classList.toggle('active', tab === previewTab)
    btn.classList.toggle('live', tab === activeMode && activeMode !== 'none' && state.tunnel.status === 'running')
  }

  for (const tab of ['quick', 'named', 'ngrok', 'tailscale', 'none']) {
    const panel = $(`tab-${tab}`)
    if (panel) panel.hidden = tab !== previewTab
  }
}

function formatInstallLabel(installing, progress, busyPrefix = '安装中', idleLabel = '安装组件') {
  if (!installing) return idleLabel
  return progress > 0 && progress < 100 ? `${busyPrefix} ${progress}%…` : `${busyPrefix}…`
}

function render(state) {
  const firstLoad = !currentState
  currentState = state
  const { settings, tunnel, running } = state
  if (firstLoad) previewTab = settings.tunnelMode || 'none'

  $('enabledToggle').checked = Boolean(settings.enabled)
  $('autoStartToggle').checked = Boolean(settings.autoStart)
  $('pinBtn').classList.toggle('active', Boolean(state.pinned))

  const dot = $('statusDot')
  const badge = $('statusBadge')
  dot.className = 'dot'
  badge.className = 'status-tag'

  if (!running) {
    badge.textContent = settings.enabled ? '异常' : '已停用'
  } else if (state.publicMcpUrl) {
    dot.classList.add('online')
    badge.classList.add('online')
    badge.textContent = '公网在线'
  } else if (settings.tunnelMode !== 'none' && (tunnel.status === 'starting' || tunnel.installing || tunnel.installingNgrok)) {
    dot.classList.add('local')
    badge.textContent = tunnel.installing || tunnel.installingNgrok ? '下载组件' : '连接中'
  } else {
    dot.classList.add('local')
    badge.textContent = '仅本机'
  }

  setIfClean('instanceName', settings.instanceName)
  setIfClean('accessKey', settings.accessKey)
  setIfClean('publicUrl', settings.publicUrl)
  setIfClean('oneClickHostname', extractHostname(settings.publicUrl))
  setIfClean('customPublicUrl', settings.customPublicUrl || '')
  setIfClean('tunnelName', settings.tunnelName)
  setIfClean('ngrokAuthToken', settings.ngrokAuthToken)
  setIfClean('ngrokDomain', settings.ngrokDomain)
  setIfClean('portInput', settings.port)
  setIfClean('endpointPath', settings.endpointPath)
  setIfClean('customInstructions', settings.customInstructions)
  setIfClean('externalMcpsInput', formatExternalMcps(settings.externalMcps))

  renderTabs(state)

  // Endpoint bar (displays & copies full 1-click URL with ?key= included!)
  const isAllocating = running && settings.tunnelMode !== 'none' && !state.publicMcpUrl && (tunnel.status === 'starting' || tunnel.installing || tunnel.installingNgrok)
  const targetCopyUrl = state.connectUrl || state.directKeyUrl || state.publicMcpUrl || state.localKeyUrl || state.localUrl
  const displayUrl = isAllocating ? '正在准备公网地址…' : targetCopyUrl
  $('primaryUrl').textContent = displayUrl
  $('primaryUrl').title = isAllocating ? '正在准备公网地址，点击可先复制本机带 Key 地址' : `${targetCopyUrl}（点击一键复制）`

  // Tunnel section subtitle
  if (!settings.enabled) {
    $('tunnelStateText').textContent = '服务已暂停'
  } else if (tunnel.installing) {
    $('tunnelStateText').textContent = formatInstallLabel(true, tunnel.installProgress, '下载 cloudflared')
  } else if (tunnel.installingNgrok) {
    $('tunnelStateText').textContent = formatInstallLabel(true, tunnel.ngrokInstallProgress, '下载 ngrok')
  } else if (settings.tunnelMode === 'none') {
    $('tunnelStateText').textContent = (settings.customPublicUrl || settings.publicUrl) ? '外部反代' : '已关闭'
  } else {
    const stateMap = { running: '已连通', starting: '连接中…', error: '异常', stopped: '未启动' }
    $('tunnelStateText').textContent = `${MODE_NAMES[settings.tunnelMode]} · ${stateMap[tunnel.status] || tunnel.status}`
  }

  // Tab: Quick
  const isQuickRunning = settings.tunnelMode === 'quick' && tunnel.status === 'running'
  if (tunnel.installing) {
    $('quickStateHint').textContent = formatInstallLabel(true, tunnel.installProgress, '正在下载组件')
  } else if (!tunnel.binaryInstalled) {
    $('quickStateHint').textContent = '首次使用需下载组件（自动加速）'
  } else {
    $('quickStateHint').textContent = isQuickRunning ? '当前生效中' : '免配置随机域名'
  }
  const quickInstallBtn = $('quickInstallBtn')
  quickInstallBtn.hidden = Boolean(tunnel.binaryInstalled)
  quickInstallBtn.disabled = Boolean(tunnel.installing) || busyButtons.has(quickInstallBtn)
  quickInstallBtn.textContent = formatInstallLabel(tunnel.installing, tunnel.installProgress, '安装中', '安装组件')

  const activateQuickBtn = $('activateQuickBtn')
  activateQuickBtn.disabled = Boolean(tunnel.installing) || busyButtons.has(activateQuickBtn)
  activateQuickBtn.textContent = isQuickRunning ? '换新地址' : '开启'

  // Tab: Cloudflare Named
  const cfReady = Boolean(tunnel.binaryInstalled && tunnel.authenticated)
  $('cfSetupBar').hidden = cfReady
  $('cfAuthedBar').hidden = !cfReady
  if (!cfReady) {
    if (!tunnel.binaryInstalled) {
      $('cfSetupHint').textContent = tunnel.installing
        ? formatInstallLabel(true, tunnel.installProgress, '下载中')
        : '缺少 cloudflared'
    } else if (tunnel.loginState === 'waiting') {
      $('cfSetupHint').textContent = '等待浏览器授权…'
    } else {
      $('cfSetupHint').textContent = '未登录 Cloudflare'
    }
    const installCfBtn = $('installCfBtn')
    installCfBtn.hidden = Boolean(tunnel.binaryInstalled)
    installCfBtn.disabled = Boolean(tunnel.installing) || busyButtons.has(installCfBtn)
    installCfBtn.textContent = formatInstallLabel(tunnel.installing, tunnel.installProgress, '安装中', '安装组件')

    const openCfLoginUrlBtn = $('openCfLoginUrlBtn')
    openCfLoginUrlBtn.hidden = !tunnel.loginUrl || Boolean(tunnel.authenticated)

    const loginCfBtn = $('loginCfBtn')
    loginCfBtn.hidden = !tunnel.binaryInstalled || Boolean(tunnel.authenticated)
    loginCfBtn.disabled = busyButtons.has(loginCfBtn)
    loginCfBtn.textContent = tunnel.loginState === 'waiting' ? '重新获取' : '登录授权'
  }
  $('cfOneClickBox').hidden = manualNamedOpen
  $('cfManualBox').hidden = !manualNamedOpen

  // Tab: ngrok
  const installNgrokBtn = $('installNgrokBtn')
  installNgrokBtn.hidden = Boolean(tunnel.ngrokInstalled)
  installNgrokBtn.disabled = Boolean(tunnel.installingNgrok) || busyButtons.has(installNgrokBtn)
  installNgrokBtn.textContent = formatInstallLabel(tunnel.installingNgrok, tunnel.ngrokInstallProgress, '下载中', '安装')

  // Tab: Tailscale
  const ts = tunnel.tailscale || {}
  if (!ts.installed) {
    $('tsStatusText').textContent = '未安装 Tailscale'
    $('openTsDownloadBtn').hidden = false
  } else if (!ts.running) {
    $('tsStatusText').textContent = 'Tailscale 未登录'
    $('openTsDownloadBtn').hidden = true
  } else {
    $('tsStatusText').textContent = `${ts.url}${settings.endpointPath}`
    $('openTsDownloadBtn').hidden = true
  }

  const errMsg = state.serverError || tunnel.error || tunnel.loginError
  $('tunnelError').hidden = !errMsg
  $('tunnelError').textContent = errMsg || ''
  $('settingsError').hidden = !state.serverError
  $('settingsError').textContent = state.serverError || ''

  // Local client chips
  const clientList = $('clientList')
  clientList.innerHTML = ''
  const shortNames = {
    'claude-desktop': 'Claude',
    cursor: 'Cursor',
    windsurf: 'Windsurf',
    'claude-code': 'Claude Code',
    codex: 'Codex',
  }
  for (const c of state.localClients || []) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = `chip${c.configured ? ' active' : ''}${!c.detected && !c.configured ? ' undetected' : ''}`
    chip.title = c.configured
      ? `已接入 ${c.name}（点击移除）`
      : (c.detected ? `一键写入 ${c.name}` : `未检测到 ${c.name}（点击可预写配置）`)
    const mark = document.createElement('span')
    mark.className = 'chip-mark'
    mark.textContent = c.configured ? '✓' : '+'
    const label = document.createElement('span')
    label.textContent = shortNames[c.id] || c.name
    chip.append(mark, label)
    chip.addEventListener('click', () => {
      void runButtonAction(chip, {
        action: c.configured ? 'remove_client' : 'inject_client',
        clientId: c.id,
      }, {
        successToast: c.configured ? `已移除 ${shortNames[c.id] || c.name}` : `已写入 ${shortNames[c.id] || c.name}`,
      })
    })
    clientList.appendChild(chip)
  }

  // Settings & Footer
  $('toolCountBadge').textContent = `${state.toolCount} 工具`
  $('tokenCountText').textContent = `已授权设备：${(state.tokens || []).length}`

  const audits = state.auditLog || []
  const latest = audits[0]
  $('footStatus').textContent = latest
    ? `${latest.ok ? '✓' : '✗'} ${latest.tool} · ${latest.durationMs}ms`
    : state.localUrl.replace(/^http:\/\//, '')

  const auditList = $('auditList')
  auditList.innerHTML = ''
  if (audits.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'muted'
    empty.textContent = '暂无调用记录'
    auditList.appendChild(empty)
  } else {
    for (const a of audits) {
      const item = document.createElement('div')
      item.className = 'audit-row'
      const time = new Date(a.time).toLocaleTimeString('zh-CN', { hour12: false })
      const left = document.createElement('span')
      left.className = a.ok ? '' : 'err'
      left.textContent = `${time}  ${a.tool}`
      const right = document.createElement('span')
      right.className = 'muted'
      right.textContent = `${a.durationMs}ms`
      item.append(left, right)
      auditList.appendChild(item)
    }
  }
}

// Header & view toggles
$('enabledToggle').addEventListener('change', e => {
  void callAction({ action: 'toggle_enabled', enabled: e.target.checked })
})

$('settingsBtn').addEventListener('click', () => setView(activeView === 'settings' ? 'main' : 'settings'))
$('backMainBtn').addEventListener('click', () => setView('main'))
$('guideBtn').addEventListener('click', () => setView('guide'))
$('backFromGuideBtn').addEventListener('click', () => setView('main'))

for (const btn of document.querySelectorAll('[data-ext]')) {
  btn.addEventListener('click', () => {
    void window.pcMcp.invoke({ action: 'open_external', url: btn.dataset.ext })
  })
}

$('pinBtn').addEventListener('click', () => {
  void callAction({ action: 'set_pinned', pinned: !currentState?.pinned })
})

$('hideBtn').addEventListener('click', () => {
  void window.pcMcp.invoke({ action: 'hide_window' })
})

$('quitBtn').addEventListener('click', () => {
  void window.pcMcp.invoke({ action: 'quit_app' })
})

$('autoStartToggle').addEventListener('change', async e => {
  const checked = e.target.checked
  const res = await callAction({
    action: 'save_settings',
    settings: { autoStart: checked },
  }, { successToast: checked ? '已开启自启' : '已关闭自启' })
  if (!res && currentState) {
    $('autoStartToggle').checked = Boolean(currentState.settings.autoStart)
  }
})

// Preview-only tab selection
for (const btn of document.querySelectorAll('.seg-btn')) {
  btn.addEventListener('click', () => {
    previewTab = btn.dataset.tab
    if (currentState) renderTabs(currentState)
  })
}

$('toggleManualNamedBtn').addEventListener('click', () => {
  manualNamedOpen = true
  if (currentState) render(currentState)
})

$('backOneClickBtn').addEventListener('click', () => {
  manualNamedOpen = false
  if (currentState) render(currentState)
})

// Auto-save inline credentials (revert input value if validation fails)
for (const id of ['instanceName', 'accessKey']) {
  const el = $(id)
  el.addEventListener('input', () => dirtyFields.add(id))
  el.addEventListener('change', async () => {
    dirtyFields.delete(id)
    const res = await callAction({ action: 'save_settings', settings: { [id]: el.value } }, { successToast: '已保存' })
    if (!res && currentState) {
      el.value = currentState.settings[id] ?? ''
    }
  })
}

// Keep dirty protection across focus changes until the form is actually submitted!
for (const id of ['oneClickHostname', 'publicUrl', 'tunnelName', 'ngrokAuthToken', 'ngrokDomain', 'customPublicUrl', 'portInput', 'endpointPath', 'customInstructions', 'externalMcpsInput']) {
  const el = $(id)
  if (!el) continue
  el.addEventListener('input', () => dirtyFields.add(id))
}

// Copy actions (1-click copies URL + ?key= together!)
const copyActiveUrl = async () => {
  if (!currentState) return
  const target = currentState.connectUrl || currentState.directKeyUrl || currentState.publicMcpUrl || currentState.localKeyUrl || currentState.localUrl
  const label = currentState.publicMcpUrl ? '已复制公网直连地址（含 Key）' : '已复制本机直连地址（含 Key）'
  await copyToClipboard(target, label)
}

$('primaryUrl').addEventListener('click', copyActiveUrl)
$('copyUrlBtn').addEventListener('click', copyActiveUrl)

$('randomKeyBtn').addEventListener('click', () => {
  dirtyFields.delete('accessKey')
  void runButtonAction($('randomKeyBtn'), { action: 'regenerate_key' }, { successToast: '密码已更新' })
})

$('copyKeyBtn').addEventListener('click', async () => {
  if (!currentState) return
  await copyToClipboard(currentState.settings.accessKey, '已复制密码')
})

// Mode activators
$('quickInstallBtn').addEventListener('click', () => {
  showToast('正在下载 cloudflared…')
  void runButtonAction($('quickInstallBtn'), { action: 'tunnel_install' }, { successToast: '组件安装完成' })
})

$('activateQuickBtn').addEventListener('click', () => {
  previewTab = 'quick'
  const needInstall = !currentState?.tunnel?.binaryInstalled
  const alreadyQuick = currentState?.settings?.tunnelMode === 'quick' && currentState?.tunnel?.status === 'running'
  if (needInstall) showToast('正在自动下载组件并开启…')
  void runButtonAction($('activateQuickBtn'), {
    action: 'save_settings',
    settings: { tunnelMode: 'quick' },
    forceTunnelRestart: alreadyQuick,
  }, {
    successToast: alreadyQuick ? '正在更换地址…' : '已开启临时穿透',
    checkTunnelStart: true,
  })
})

$('installCfBtn').addEventListener('click', () => {
  showToast('正在下载 cloudflared…')
  void runButtonAction($('installCfBtn'), { action: 'tunnel_install' }, { successToast: '组件安装完成' })
})

async function triggerCfLogin(btn, force = false) {
  showToast('正在打开浏览器授权…')
  const res = await runButtonAction(btn, { action: 'tunnel_login', force })
  if (IS_WEB_CONSOLE && res?.loginInfo?.loginUrl) {
    void window.pcMcp.invoke({ action: 'open_external', url: res.loginInfo.loginUrl })
  }
}

$('loginCfBtn').addEventListener('click', () => {
  void triggerCfLogin($('loginCfBtn'), false)
})

$('reloginCfBtn').addEventListener('click', () => {
  void triggerCfLogin($('reloginCfBtn'), true)
})

$('openCfLoginUrlBtn').addEventListener('click', () => {
  const url = currentState?.tunnel?.loginUrl
  if (url) void window.pcMcp.invoke({ action: 'open_external', url })
})

$('oneClickNamedBtn').addEventListener('click', () => {
  const hostname = $('oneClickHostname').value.trim()
  if (!hostname) {
    showToast('请填写子域名', true)
    return
  }
  previewTab = 'named'
  showToast('正在绑定域名…')
  void runButtonAction($('oneClickNamedBtn'), {
    action: 'tunnel_setup_named',
    hostname,
  }, {
    successToast: '域名已固定并启动',
    clearDirtyIds: ['oneClickHostname', 'publicUrl', 'tunnelName'],
    checkTunnelStart: true,
  })
})

$('applyManualNamedBtn').addEventListener('click', () => {
  previewTab = 'named'
  void runButtonAction($('applyManualNamedBtn'), {
    action: 'save_settings',
    settings: {
      tunnelMode: 'named',
      publicUrl: $('publicUrl').value.trim(),
      tunnelName: $('tunnelName').value.trim(),
      tunnelToken: '',
    },
    forceTunnelRestart: true,
  }, {
    successToast: '已启用',
    clearDirtyIds: ['publicUrl', 'tunnelName', 'oneClickHostname'],
    checkTunnelStart: true,
  })
})

$('installNgrokBtn').addEventListener('click', () => {
  showToast('正在下载 ngrok…')
  void runButtonAction($('installNgrokBtn'), { action: 'ngrok_install' }, { successToast: 'ngrok 已就绪' })
})

$('openNgrokDashBtn').addEventListener('click', () => {
  void window.pcMcp.invoke({ action: 'open_external', url: 'https://dashboard.ngrok.com/domains' })
})

$('activateNgrokBtn').addEventListener('click', () => {
  previewTab = 'ngrok'
  if (!currentState?.tunnel?.ngrokInstalled) {
    showToast('正在自动下载 ngrok 并启用…')
  }
  void runButtonAction($('activateNgrokBtn'), {
    action: 'save_settings',
    settings: {
      tunnelMode: 'ngrok',
      ngrokAuthToken: $('ngrokAuthToken').value.trim(),
      ngrokDomain: $('ngrokDomain').value.trim(),
    },
    forceTunnelRestart: true,
  }, {
    successToast: '已启动 ngrok',
    clearDirtyIds: ['ngrokAuthToken', 'ngrokDomain'],
    checkTunnelStart: true,
  })
})

$('openTsDownloadBtn').addEventListener('click', () => {
  void window.pcMcp.invoke({ action: 'open_external', url: 'https://tailscale.com/download' })
})

$('activateTsBtn').addEventListener('click', () => {
  previewTab = 'tailscale'
  void runButtonAction($('activateTsBtn'), {
    action: 'save_settings',
    settings: { tunnelMode: 'tailscale' },
    forceTunnelRestart: true,
  }, {
    successToast: '已启动 Tailscale Funnel',
    checkTunnelStart: true,
  })
})

$('activateNoneBtn').addEventListener('click', () => {
  previewTab = 'none'
  void runButtonAction($('activateNoneBtn'), {
    action: 'save_settings',
    settings: {
      tunnelMode: 'none',
      customPublicUrl: $('customPublicUrl').value.trim(),
    },
  }, {
    successToast: '已应用',
    clearDirtyIds: ['customPublicUrl'],
  })
})

$('copyJsonBtn').addEventListener('click', async () => {
  if (!currentState?.genericJsonSnippet) return
  await copyToClipboard(currentState.genericJsonSnippet, '已复制 JSON')
})

$('saveAdvBtn').addEventListener('click', () => {
  void runButtonAction($('saveAdvBtn'), {
    action: 'save_settings',
    settings: {
      port: Number($('portInput').value),
      endpointPath: $('endpointPath').value,
      customInstructions: $('customInstructions').value,
      externalMcps: parseExternalMcps($('externalMcpsInput').value, currentState?.settings?.externalMcps),
    },
  }, {
    successToast: '已保存',
    clearDirtyIds: ['portInput', 'endpointPath', 'customInstructions', 'externalMcpsInput'],
  })
})

$('revokeAllBtn').addEventListener('click', () => {
  void runButtonAction($('revokeAllBtn'), { action: 'revoke_all_tokens' }, { successToast: '已清空授权' })
})

const stopStateSub = window.pcMcp.onState(state => render(state))
window.addEventListener('pagehide', () => {
  try { stopStateSub?.() } catch {}
})
void callAction({ action: 'status' })
