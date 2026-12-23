/* global window, document, navigator, fetch */
if (!window.pcMcp) {
  const listeners = new Set()
  const callWeb = async payload => {
    if (payload?.action === 'copy_text') {
      await navigator.clipboard.writeText(String(payload.text ?? ''))
      return { ok: true }
    }
    if (payload?.action === 'open_external' && payload.url) {
      window.open(String(payload.url), '_blank', 'noopener')
      return { ok: true }
    }
    const res = await fetch('/__admin/api', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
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
      listeners.add(cb)
      const timer = setInterval(async () => {
        try {
          const snap = await callWeb({ action: 'status' })
          if (snap && snap.settings) cb(snap)
        } catch {}
      }, 3000)
      return () => {
        clearInterval(timer)
        listeners.delete(cb)
      }
    },
  }
}

const $ = id => document.getElementById(id)

let currentState = null
let previewTab = null
let manualNamedOpen = false
let activeView = 'main' // 'main' | 'settings' | 'guide'
let toastTimer = null
const dirtyFocusFields = new Set()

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
  toastTimer = setTimeout(() => { el.hidden = true }, 2000)
}

async function callAction(payload, successToast = '') {
  try {
    const next = await window.pcMcp.invoke(payload)
    if (next && next.settings) render(next)
    if (successToast) showToast(successToast)
    return next
  } catch (err) {
    showToast(err?.message || String(err), true)
    return null
  }
}

function setView(nextView) {
  activeView = nextView
  $('viewMain').hidden = activeView !== 'main'
  $('viewSettings').hidden = activeView !== 'settings'
  $('viewGuide').hidden = activeView !== 'guide'
  $('settingsBtn').classList.toggle('active', activeView === 'settings')
}

function formatExternalMcps(list = []) {
  return list.map(m => `${m.id} = ${[m.command, ...(m.args || [])].join(' ')}`).join('\n')
}

function parseExternalMcps(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const out = []
  for (const line of lines) {
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const id = line.slice(0, eq).trim()
    const rhs = line.slice(eq + 1).trim()
    const parts = rhs.match(/(?:[^\s"]+|"[^"]*")+/g)?.map(s => s.replace(/^"|"$/g, '')) || []
    if (id && parts.length > 0) {
      out.push({ id, command: parts[0], args: parts.slice(1), enabled: true, prefix: true })
    }
  }
  return out
}

function setIfNotFocused(id, value) {
  const el = $(id)
  if (!el || document.activeElement === el || dirtyFocusFields.has(id)) return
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
  } else if (state.publicMcpUrl && (settings.tunnelMode === 'none' || tunnel.status === 'running')) {
    dot.classList.add('online')
    badge.classList.add('online')
    badge.textContent = '公网在线'
  } else if (settings.tunnelMode !== 'none' && tunnel.status === 'starting') {
    dot.classList.add('local')
    badge.textContent = '连接中'
  } else {
    dot.classList.add('local')
    badge.textContent = '仅本机'
  }

  setIfNotFocused('instanceName', settings.instanceName)
  setIfNotFocused('accessKey', settings.accessKey)
  setIfNotFocused('publicUrl', settings.publicUrl)
  setIfNotFocused('oneClickHostname', extractHostname(settings.publicUrl))
  setIfNotFocused('customPublicUrl', settings.tunnelMode === 'none' ? settings.publicUrl : '')
  setIfNotFocused('tunnelName', settings.tunnelName)
  setIfNotFocused('ngrokAuthToken', settings.ngrokAuthToken)
  setIfNotFocused('ngrokDomain', settings.ngrokDomain)
  setIfNotFocused('portInput', settings.port)
  setIfNotFocused('endpointPath', settings.endpointPath)
  setIfNotFocused('customInstructions', settings.customInstructions)
  setIfNotFocused('externalMcpsInput', formatExternalMcps(settings.externalMcps))

  renderTabs(state)

  // Endpoint bar
  const displayUrl = state.publicMcpUrl
    || (settings.tunnelMode !== 'none' && tunnel.status === 'starting' ? '正在分配地址…' : state.localUrl)
  $('primaryUrl').textContent = displayUrl
  $('primaryUrl').title = `${displayUrl}（点击复制）`
  $('copyDirectUrlBtn').hidden = !state.directKeyUrl

  // Tunnel section subtitle
  if (settings.tunnelMode === 'none') {
    $('tunnelStateText').textContent = settings.publicUrl ? '外部反代' : '已关闭'
  } else {
    const stateMap = { running: '已连通', starting: '连接中…', error: '异常', stopped: '未启动' }
    $('tunnelStateText').textContent = `${MODE_NAMES[settings.tunnelMode]} · ${stateMap[tunnel.status] || tunnel.status}`
  }

  // Tab: Quick
  const isQuick = settings.tunnelMode === 'quick'
  $('quickStateHint').textContent = isQuick && tunnel.status === 'running' ? '当前生效中' : '零配置临时域名'
  $('activateQuickBtn').textContent = isQuick ? '换新地址' : '开启'

  // Tab: Cloudflare Named
  const cfReady = Boolean(tunnel.binaryInstalled && tunnel.authenticated)
  $('cfSetupBar').hidden = cfReady
  if (!cfReady) {
    $('cfSetupHint').textContent = !tunnel.binaryInstalled ? '缺少 cloudflared' : '未登录 Cloudflare'
    $('installCfBtn').hidden = Boolean(tunnel.binaryInstalled)
    $('installCfBtn').disabled = Boolean(tunnel.installing)
    $('installCfBtn').textContent = tunnel.installing ? '安装中…' : '安装组件'
    $('loginCfBtn').hidden = !tunnel.binaryInstalled || Boolean(tunnel.authenticated)
  }
  $('cfOneClickBox').hidden = manualNamedOpen
  $('cfManualBox').hidden = !manualNamedOpen

  // Tab: ngrok
  $('installNgrokBtn').hidden = Boolean(tunnel.ngrokInstalled)
  $('installNgrokBtn').disabled = Boolean(tunnel.installingNgrok)
  $('installNgrokBtn').textContent = tunnel.installingNgrok ? '下载中…' : '安装'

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

  // Local client chips
  const clientList = $('clientList')
  clientList.innerHTML = ''
  const shortNames = { 'claude-desktop': 'Claude', cursor: 'Cursor', windsurf: 'Windsurf', 'claude-code': 'Claude Code', codex: 'Codex' }
  for (const c of state.localClients || []) {
    const chip = document.createElement('button')
    chip.type = 'button'
    chip.className = 'chip' + (c.configured ? ' active' : '')
    chip.title = c.configured ? `点击从 ${c.name} 移除` : `点击接入 ${c.name}`
    const mark = document.createElement('span')
    mark.className = 'chip-mark'
    mark.textContent = c.configured ? '✓' : '+'
    const label = document.createElement('span')
    label.textContent = shortNames[c.id] || c.name
    chip.append(mark, label)
    chip.onclick = () => {
      if (c.configured) {
        void callAction({ action: 'remove_client', clientId: c.id }, `已移除 ${c.name}`)
      } else {
        void callAction({ action: 'inject_client', clientId: c.id }, `已接入 ${c.name}`)
      }
    }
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

$('autoStartToggle').addEventListener('change', e => {
  void callAction({ action: 'save_settings', settings: { autoStart: e.target.checked } }, e.target.checked ? '已开启自启' : '已关闭自启')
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

// Auto-save inline credentials
for (const id of ['instanceName', 'accessKey']) {
  const el = $(id)
  el.addEventListener('input', () => dirtyFocusFields.add(id))
  el.addEventListener('change', () => {
    dirtyFocusFields.delete(id)
    void callAction({ action: 'save_settings', settings: { [id]: el.value } }, '已保存')
  })
  el.addEventListener('blur', () => dirtyFocusFields.delete(id))
}

for (const id of ['oneClickHostname', 'publicUrl', 'tunnelName', 'ngrokAuthToken', 'ngrokDomain', 'customPublicUrl', 'portInput', 'endpointPath', 'customInstructions', 'externalMcpsInput']) {
  const el = $(id)
  if (!el) continue
  el.addEventListener('input', () => dirtyFocusFields.add(id))
  el.addEventListener('blur', () => dirtyFocusFields.delete(id))
}

// Copy actions
const copyActiveUrl = async () => {
  if (!currentState) return
  const target = currentState.publicMcpUrl || currentState.localUrl
  await window.pcMcp.invoke({ action: 'copy_text', text: target })
  showToast('已复制地址')
}

$('primaryUrl').addEventListener('click', copyActiveUrl)
$('copyUrlBtn').addEventListener('click', copyActiveUrl)

$('copyDirectUrlBtn').addEventListener('click', async () => {
  if (!currentState?.directKeyUrl) return
  await window.pcMcp.invoke({ action: 'copy_text', text: currentState.directKeyUrl })
  showToast('已复制带 Key 地址')
})

$('randomKeyBtn').addEventListener('click', () => {
  dirtyFocusFields.delete('accessKey')
  void callAction({ action: 'regenerate_key' }, '密码已更新')
})

$('copyKeyBtn').addEventListener('click', async () => {
  if (!currentState) return
  await window.pcMcp.invoke({ action: 'copy_text', text: $('accessKey').value || currentState.settings.accessKey })
  showToast('已复制密码')
})

// Mode activators
$('activateQuickBtn').addEventListener('click', () => {
  previewTab = 'quick'
  const alreadyQuick = currentState?.settings?.tunnelMode === 'quick'
  void callAction({
    action: 'save_settings',
    settings: { tunnelMode: 'quick' },
    forceTunnelRestart: alreadyQuick,
  }, alreadyQuick ? '正在更换地址…' : '已开启临时穿透')
})

$('installCfBtn').addEventListener('click', () => {
  showToast('正在安装…')
  void callAction({ action: 'tunnel_install' }, '安装完成')
})

$('loginCfBtn').addEventListener('click', () => {
  showToast('请在浏览器完成授权')
  void callAction({ action: 'tunnel_login' })
})

$('oneClickNamedBtn').addEventListener('click', () => {
  const hostname = $('oneClickHostname').value.trim()
  if (!hostname) {
    showToast('请填写子域名', true)
    return
  }
  previewTab = 'named'
  showToast('正在绑定域名…')
  void callAction({ action: 'tunnel_setup_named', hostname }, '域名已固定并启动')
})

$('applyManualNamedBtn').addEventListener('click', () => {
  previewTab = 'named'
  void callAction({
    action: 'save_settings',
    settings: {
      tunnelMode: 'named',
      publicUrl: $('publicUrl').value.trim(),
      tunnelName: $('tunnelName').value.trim(),
    },
    forceTunnelRestart: true,
  }, '已启用')
})

$('installNgrokBtn').addEventListener('click', () => {
  showToast('正在下载 ngrok…')
  void callAction({ action: 'ngrok_install' }, 'ngrok 已就绪')
})

$('openNgrokDashBtn').addEventListener('click', () => {
  void window.pcMcp.invoke({ action: 'open_external', url: 'https://dashboard.ngrok.com/domains' })
})

$('activateNgrokBtn').addEventListener('click', () => {
  previewTab = 'ngrok'
  void callAction({
    action: 'save_settings',
    settings: {
      tunnelMode: 'ngrok',
      ngrokAuthToken: $('ngrokAuthToken').value.trim(),
      ngrokDomain: $('ngrokDomain').value.trim(),
    },
    forceTunnelRestart: true,
  }, '已启动 ngrok')
})

$('openTsDownloadBtn').addEventListener('click', () => {
  void window.pcMcp.invoke({ action: 'open_external', url: 'https://tailscale.com/download/windows' })
})

$('activateTsBtn').addEventListener('click', () => {
  previewTab = 'tailscale'
  void callAction({
    action: 'save_settings',
    settings: { tunnelMode: 'tailscale' },
    forceTunnelRestart: true,
  }, '正在启动 Tailscale')
})

$('activateNoneBtn').addEventListener('click', () => {
  previewTab = 'none'
  void callAction({
    action: 'save_settings',
    settings: {
      tunnelMode: 'none',
      publicUrl: $('customPublicUrl').value.trim(),
    },
  }, '已应用')
})

$('copyJsonBtn').addEventListener('click', async () => {
  if (!currentState?.genericJsonSnippet) return
  await window.pcMcp.invoke({ action: 'copy_text', text: currentState.genericJsonSnippet })
  showToast('已复制 JSON')
})

$('saveAdvBtn').addEventListener('click', () => {
  for (const id of ['portInput', 'endpointPath', 'customInstructions', 'externalMcpsInput']) {
    dirtyFocusFields.delete(id)
  }
  void callAction({
    action: 'save_settings',
    settings: {
      port: Number($('portInput').value),
      endpointPath: $('endpointPath').value,
      customInstructions: $('customInstructions').value,
      externalMcps: parseExternalMcps($('externalMcpsInput').value),
    },
  }, '已保存')
})

$('revokeAllBtn').addEventListener('click', () => {
  void callAction({ action: 'revoke_all_tokens' }, '已清空授权')
})

window.pcMcp.onState(state => render(state))
void callAction({ action: 'status' })
