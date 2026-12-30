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
        const epoch = publicEpoch
        try {
          const snap = await callWeb({ action: 'status' })
          if (epoch === publicEpoch && snap?.settings) cb(snap)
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
let preferredChannel = ''
let revealKey = false
let savingKey = false
try { preferredChannel = window.localStorage.getItem('pc-mcp.channel') || '' } catch {}
let showVirtual = false
let selectedAdapter = ''
let pendingPublic = null
// A slow status / settings response must not restore a URL from before a switch.
let publicEpoch = 0
let pendingMode = ''
let pendingMaster = null
let pendingLan = null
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
  custom: '自定义反向代理',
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

async function callAction(payload, { successToast = '', clearDirtyIds = [], checkTunnelStart = false, current = () => true } = {}) {
  const epoch = publicEpoch
  try {
    const next = await window.pcMcp.invoke(payload)
    if (!current()) return null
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
      if (epoch === publicEpoch) render(next)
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
    if (current()) showToast(err?.message || String(err), true)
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
  if (revealKey) setKeyVisibility(false)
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

function publicMode(settings) {
  return pendingMode || pendingPublic?.mode || (settings.tunnelMode !== 'none' ? settings.tunnelMode : settings.preferredTunnelMode || 'quick')
}

function publicProvider(state) {
  const mode = state.settings.tunnelMode
  if (mode !== 'quick') return MODE_NAMES[mode] || ''
  const host = extractHostname(state.publicMcpUrl)
  if (/(?:^|\.)pinggy(?:-free)?\.(?:link|net)$/i.test(host)) return 'Pinggy'
  if (host.endsWith('.trycloudflare.com')) return 'Cloudflare'
  return '临时隧道'
}

function shutdownError(state) {
  return state.tunnel.status === 'error' && state.tunnel.mode === 'none' && state.tunnel.error
}

function checkStage({ tunnel, settings, running, proxyError }) {
  if (!running || !settings.enabled || proxyError || settings.tunnelMode === 'none' ||
      tunnel.mode !== settings.tunnelMode || tunnel.status !== 'checking') return ''
  const phase = tunnel.readiness?.phase
  return phase === 'dns' ? '解析中' : phase === 'retry' ? '待重试' : '验证中'
}

function publicEndpoint(state) {
  const { tunnel, settings, running, publicMcpUrl } = state
  if (pendingMaster !== null || pendingPublic || !running || !settings.enabled || !publicMcpUrl ||
      settings.tunnelMode === 'none' || tunnel.mode !== settings.tunnelMode || tunnel.status !== 'running') return null
  return state.httpEndpoints.find(item => item.id === 'public' && item.url === publicMcpUrl)
}

function renderProxyHint() {
  const port = Number($('proxyPort').value)
  const valid = port !== currentState.settings.port && port && $('proxyPort').checkValidity()
  $('proxyHint').textContent = valid
    ? `反代上游请指向 http://127.0.0.1:${port}。关闭开关只停止此专用入口，不会停止外部代理。`
    : '请填写不同于本机主端口的有效端口，避免对外暴露管理页面。'
}

function renderTabs(state) {
  for (const tab of document.querySelectorAll('[data-channel]')) {
    const channel = tab.dataset.channel
    const selected = channel === preferredChannel
    const isLan = channel === 'lan'
    const saved = isLan ? Boolean(state.settings.lanBinding) : state.settings.tunnelMode !== 'none'
    const live = state.running && Boolean(isLan ? state.lanUrl : publicEndpoint(state))
    const stage = !isLan && checkStage(state)
    const changing = pendingMaster !== null || (isLan ? pendingLan !== null : pendingPublic !== null)
    const paused = !state.settings.enabled && saved
    const trouble = isLan ? state.lanError : state.proxyError || state.tunnel.error
    const uncertain = !isLan && shutdownError(state)
    tab.setAttribute('aria-selected', String(selected))
    tab.tabIndex = selected ? 0 : -1
    tab.classList.toggle('live', live && !changing && !uncertain)
    tab.classList.toggle('pending', Boolean(uncertain) || changing || (saved && !live && !paused))
    $(`${channel}Panel`).hidden = !selected
    $(`${channel}TabState`).textContent = changing ? '切换中' : uncertain ? '请检查' : paused ? '已暂停' : live ? '已开启'
      : !saved ? '已关闭' : stage || (trouble ? '异常' : '连接中')
  }
}

function formatInstallLabel(installing, progress, busyPrefix = '安装中', idleLabel = '安装组件') {
  if (!installing) return idleLabel
  return progress > 0 && progress < 100 ? `${busyPrefix} ${progress}%…` : `${busyPrefix}…`
}

function rememberChannel(channel) {
  preferredChannel = channel
  // Never store a URL or credential in browser storage.
  try { window.localStorage.setItem('pc-mcp.channel', channel) } catch {}
}

function activeEndpoint() {
  if (!currentState) return null
  if (preferredChannel === 'public') return publicEndpoint(currentState)
  if (pendingMaster !== null || pendingLan !== null) return null
  return currentState.httpEndpoints.find(item => item.id === preferredChannel && item.url)
}

function renderConnection() {
  const endpoint = activeEndpoint()
  const { settings } = currentState
  const slot = $(`${preferredChannel}Address`)
  if (slot !== $('endpointBox').parentElement) slot.appendChild($('endpointBox'))
  $('endpointBox').hidden = !endpoint
  const direct = Boolean(endpoint?.directUrl)
  const ready = Boolean(endpoint) && !savingKey
  const display = $('primaryUrl')
  display.textContent = !endpoint ? ''
    : !direct ? endpoint.url : revealKey ? endpoint.directUrl : `${endpoint.url}?key=••••••••`
  display.disabled = !ready
  display.title = !endpoint ? '' : direct ? '点击复制完整直连地址（含密码）' : '点击复制纯地址（不含密码）'
  $('copyUrlBtn').disabled = !ready || !direct
  $('copyUrlBtn').title = settings.allowQueryKey ? '复制完整 URL，包含连接密码' : '已禁用 URL 密码，请复制 JSON 或纯地址'
  $('copyPlainBtn').disabled = !endpoint
  $('copyHttpJsonBtn').disabled = !ready
  $('copyKeyBtn').disabled = savingKey
  $('randomKeyBtn').disabled = savingKey || busyButtons.has($('randomKeyBtn'))
  const stdio = $('localFormat').value === 'stdio'
  $('localHint').textContent = stdio ? '通过本机进程连接，配置仅适用于当前电脑。' : '仅供本机使用，复制的 JSON 包含连接密码。'
  $('copyJsonBtn').disabled = stdio ? !currentState.genericJsonSnippet : savingKey || !currentState.localUrl
}

function setKeyVisibility(visible) {
  revealKey = visible
  $('accessKey').type = visible ? 'text' : 'password'
  const btn = $('showKeyBtn')
  btn.title = visible ? '隐藏密码' : '显示密码'
  btn.setAttribute('aria-label', btn.title)
  btn.setAttribute('aria-pressed', String(visible))
  if (currentState) renderConnection()
}

// Keep virtual adapters selectable, but avoid making a single physical NIC user
// choose among container bridges and virtual switches on every launch.
function isVirtualAdapter(item) {
  return /^(vEthernet|VMware|VirtualBox|vboxnet|docker|br-[a-f0-9]+|virbr|veth|tun\d|tap\d|tailscale|utun|wg\d|WSL|Hyper-V|ZeroTier|Hamachi|FlClash)/i.test(item.name)
}

function renderLan({ settings, lanInterfaces = [], lanUrl, lanError, lanDenial, running }) {
  const selected = settings.lanBinding
  const customBind = settings.bindHost !== '127.0.0.1'
  const select = $('lanInterface')
  const btn = $('lanToggle')
  const physical = lanInterfaces.filter(item => !isVirtualAdapter(item))
  const canFilter = physical.length > 0 && physical.length < lanInterfaces.length
  const visible = canFilter && !showVirtual && !(selected && isVirtualAdapter(selected)) ? physical : lanInterfaces
  const choices = selected && !visible.some(item => JSON.stringify(item) === JSON.stringify(selected)) ? [selected] : visible
  $('lanShowAll').hidden = Boolean(selected) || !canFilter
  $('lanShowAll').textContent = showVirtual ? '隐藏虚拟网卡' : '全部网卡'
  const signature = JSON.stringify(choices)
  if (select.dataset.choices !== signature || select.dataset.mode !== String(Boolean(selected))) {
    select.dataset.choices = signature
    select.dataset.mode = String(Boolean(selected))
    const options = choices.map(item => new Option(`${item.name} · ${item.address}`, JSON.stringify(item)))
    if (!selected && choices.length > 1) options.unshift(new Option('请选择可信网卡', ''))
    select.replaceChildren(...options)
    if (selected) selectedAdapter = JSON.stringify(selected)
    if (choices.length > 1 && options.some(option => option.value === selectedAdapter)) select.value = selectedAdapter
  }
  select.hidden = choices.length <= 1
  $('lanSingle').hidden = !select.hidden
  $('lanSingle').textContent = choices.length ? `${choices[0].name} · ${choices[0].address}` : '未找到可用的私网 IPv4'
  $('lanSingle').title = $('lanSingle').textContent
  const locked = !settings.enabled || pendingMaster !== null || pendingLan !== null
  select.disabled = locked || customBind || Boolean(selected)
  select.title = selected ? '关闭局域网后可更换网卡' : '选择要开放的网卡'
  $('lanShowAll').disabled = locked
  btn.checked = pendingLan ?? Boolean(selected)
  btn.disabled = locked || (!selected && (!running || !select.value || customBind))
  $('lanStatus').textContent = pendingLan !== null ? (pendingLan ? '正在开启…' : '正在关闭…') : !settings.enabled ? '已暂停'
    : customBind ? '自定义监听' : lanUrl ? '正在监听' : !selected ? '已关闭' : '未连接'
  $('lanHint').textContent = !selected && choices.length > 1 && !select.value ? '请选择一张可信网卡，再打开局域网开关。'
    : selected && choices.length > 1 ? '关闭局域网后可更换网卡。HTTP 明文传输，仅限可信网络。'
      : '私网跨网段可凭 Key 直连 · HTTP 明文传输，仅限可信网络。'
  $('lanDenial').hidden = !lanDenial
  if (lanDenial) {
    const reason = lanDenial.code === 'lan_peer_denied' ? '来源不是私网 IPv4，请检查网络路由'
      : lanDenial.code === 'lan_origin_denied' ? '拒绝跨站请求，请使用原生 MCP 客户端' : '监听配置已变更，请重新连接'
    $('lanDenial').textContent = `${new Date(lanDenial.time).toLocaleTimeString('zh-CN', { hour12: false })} 拒绝 ${lanDenial.clientIp} · ${reason}`
  }
  const error = customBind ? `主服务正在使用 --bind ${settings.bindHost}，不受此开关控制。请先恢复 --bind 127.0.0.1。` : lanError
  $('lanError').hidden = !error
  $('lanError').textContent = error || ''
}

function render(state) {
  currentState = state
  const { settings, tunnel, running } = state
  if (!['lan', 'public'].includes(preferredChannel)) {
    preferredChannel = !settings.lanBinding && settings.tunnelMode !== 'none' ? 'public' : 'lan'
  }

  $('enabledToggle').checked = pendingMaster ?? Boolean(settings.enabled)
  $('enabledToggle').disabled = pendingMaster !== null
  $('serviceNotice').hidden = running && pendingMaster === null
  $('serviceNotice').textContent = pendingMaster !== null ? (pendingMaster ? '正在恢复服务…' : '正在暂停服务…')
    : settings.enabled ? state.serverError || '本机服务未就绪' : '服务已暂停。恢复后会按原设置开启访问。'
  $('autoStartToggle').checked = Boolean(settings.autoStart)
  $('pinBtn').classList.toggle('active', Boolean(state.pinned))

  const dot = $('statusDot')
  const badge = $('statusBadge')
  const stage = checkStage(state)
  const publicLive = Boolean(publicEndpoint(state))
  dot.className = 'dot'
  badge.className = 'status-tag'

  if (!running || pendingMaster !== null) {
    badge.textContent = pendingMaster !== null ? '切换中' : settings.enabled ? '异常' : '已暂停'
  } else if (pendingPublic || stage) {
    badge.textContent = pendingPublic ? '公网切换中' : `公网${stage}`
  } else if (publicLive || state.lanUrl) {
    dot.classList.add('online')
    badge.classList.add('online')
    badge.textContent = '服务运行中'
  } else if (settings.tunnelMode !== 'none') {
    badge.textContent = state.proxyError || tunnel.error ? '公网待检查' : '公网连接中'
  } else {
    dot.classList.add('local')
    badge.textContent = settings.bindHost === '127.0.0.1' ? '仅本机' : '自定义监听'
  }

  $('profileName').textContent = settings.instanceName
  setIfClean('accessKey', settings.accessKey)
  setIfClean('publicUrl', settings.publicUrl)
  setIfClean('oneClickHostname', extractHostname(settings.publicUrl))
  setIfClean('customPublicUrl', settings.customPublicUrl || '')
  setIfClean('proxyPort', settings.proxyPort || 17881)
  setIfClean('tunnelName', settings.tunnelName)
  setIfClean('ngrokAuthToken', settings.ngrokAuthToken)
  setIfClean('ngrokDomain', settings.ngrokDomain)
  setIfClean('portInput', settings.port)
  setIfClean('endpointPath', settings.endpointPath)
  setIfClean('externalMcpsInput', formatExternalMcps(settings.externalMcps))

  renderTabs(state)
  renderLan(state)
  renderConnection()

  const mode = publicMode(settings)
  const on = settings.tunnelMode !== 'none'
  const wantOn = pendingPublic ? pendingPublic.enable : on
  const locked = !settings.enabled || pendingMaster !== null || Boolean(pendingMode) || busyButtons.has($('oneClickNamedBtn'))
  const provider = publicProvider(state)
  const status = $('tunnelStateText')
  $('publicToggle').checked = wantOn
  $('publicToggle').disabled = locked || (!wantOn && (!running || pendingPublic !== null))
  $('publicMode').value = mode
  $('publicMode').disabled = locked || wantOn || pendingPublic !== null
  $('publicSetup').disabled = locked || pendingPublic !== null
  $('publicSetup').hidden = wantOn || !settings.enabled
  for (const key of Object.keys(MODE_NAMES)) $(`tab-${key}`).hidden = mode !== key
  if (shutdownError(state)) status.textContent = '关闭未确认'
  else if (!settings.enabled) status.textContent = '已暂停'
  else if (pendingPublic && !wantOn) status.textContent = '正在关闭…'
  else if (!wantOn) status.textContent = '已关闭'
  else if (tunnel.installing) status.textContent = formatInstallLabel(true, tunnel.installProgress, '下载组件')
  else if (tunnel.installingNgrok) status.textContent = formatInstallLabel(true, tunnel.ngrokInstallProgress, '下载 ngrok')
  else if (pendingPublic) status.textContent = mode === 'custom' ? '正在验证…' : '正在连接…'
  else if (stage) status.textContent = stage
  else if (publicLive) status.textContent = mode === 'custom' ? '反代入口已验证' : `${provider} · 已连通`
  else status.textContent = state.proxyError || tunnel.error || tunnel.status === 'error' ? '连接失败' : '正在连接…'

  const reconnect = $('reconnectBtn')
  reconnect.hidden = !on || !running || pendingPublic !== null
  reconnect.disabled = locked || pendingPublic !== null || tunnel.status === 'starting'
  reconnect.textContent = mode === 'custom' ? '重新验证' : publicLive && mode === 'quick' ? '更换地址' : '重连'
  reconnect.title = mode === 'custom' ? '仅重新验证入口，不影响外部反代' : '重新连接公网隧道'
  $('proxyHint').hidden = mode !== 'custom'
  renderProxyHint()
  const hint = $('publicHint')
  hint.textContent = !settings.enabled ? '' : wantOn
    ? '关闭公网后可更换穿透方式，不影响局域网。'
    : mode === 'named' && !manualNamedOpen && (!settings.publicUrl || !(settings.tunnelName || settings.tunnelToken))
      ? '先绑定域名或填写已有隧道，再打开公网开关。' : '打开开关即可启用公网访问，请妥善保管连接密码。'
  if (stage && !pendingPublic) hint.textContent = `${tunnel.readiness?.message || '正在验证公网入口'}。公网可能已开放，验证通过后显示地址。`
  hint.hidden = !hint.textContent
  $('quickStateHint').textContent = '优先 Cloudflare，失败时尝试 Pinggy。'
  const quickInstallBtn = $('quickInstallBtn')
  quickInstallBtn.hidden = Boolean(tunnel.binaryInstalled)
  quickInstallBtn.disabled = Boolean(tunnel.installing) || busyButtons.has(quickInstallBtn)
  quickInstallBtn.textContent = formatInstallLabel(tunnel.installing, tunnel.installProgress, '安装中', '安装组件')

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
    $('tsStatusText').textContent = publicLive && settings.tunnelMode === 'tailscale' ? state.publicMcpUrl : 'Tailscale 已登录'
    $('openTsDownloadBtn').hidden = true
  }

  const publicError = stage ? '' : (mode === 'custom' && state.proxyError) || tunnel.error
  const errMsg = shutdownError(state) || (settings.enabled && (on ? publicError : mode === 'named' && tunnel.loginError))
  $('tunnelError').hidden = !errMsg
  $('tunnelError').textContent = errMsg || ''
  $('settingsError').hidden = !state.serverError
  $('settingsError').textContent = state.serverError || ''

  // Settings & Footer
  $('appVersion').textContent = state.appVersion ? `v${state.appVersion}` : ''
  $('toolCountBadge').textContent = `${state.toolCount} 工具`
  $('tokenCountText').textContent = `OAuth 授权：${(state.tokens || []).length}`

  const audits = state.auditLog || []
  $('footStatus').textContent = `${state.toolCount} 个工具  ·  v${state.appVersion}`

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
      left.className = 'audit-info'
      const tool = document.createElement('span')
      tool.className = a.ok ? 'truncate' : 'truncate err'
      tool.textContent = `${time}  ${a.ok ? '✓' : '✗'} ${a.tool}${a.jobId ? ` · ${a.jobId}` : ''}`
      tool.title = tool.textContent
      const details = document.createElement('span')
      details.className = 'muted truncate'
      const source = a.source || {}
      const channel = { lan: '局域网', public: '公网', local: '本机', http: 'HTTP' }[source.connection]
      const version = source.version ? ` ${source.version}` : ''
      const client = `${source.client || a.client || '未知客户端'}${version}`
      const tag = source.session ? `#${source.session}` : '无会话标识'
      details.textContent = [channel, tag, client, source.ip].filter(Boolean).join(' · ')
      details.title = [client, channel, source.transport?.toUpperCase(), source.ip, tag].filter(Boolean).join(' · ')
      left.append(tool, details)
      const right = document.createElement('span')
      right.className = 'muted'
      right.textContent = `${a.durationMs}ms`
      item.append(left, right)
      auditList.appendChild(item)
    }
  }
}

// Keep this view independent of periodic status snapshots and Web console polling.
let checkedRelease = null
function updateMessage(text, error = false) {
  $('updateRow').hidden = false
  $('updateMessage').className = error ? 'err-line flex-1' : 'muted flex-1'
  $('updateMessage').textContent = text
}

$('releasePageBtn').addEventListener('click', () => {
  void window.pcMcp.invoke({ action: 'open_external', url: checkedRelease?.page || 'https://github.com/MrCKR/pc-mcp/releases/latest' })
})

$('checkUpdateBtn').addEventListener('click', async () => {
  $('checkUpdateBtn').disabled = true
  $('downloadUpdateBtn').hidden = true
  checkedRelease = null
  updateMessage('正在检查 GitHub 稳定版…')
  try {
    checkedRelease = await window.pcMcp.invoke({ action: 'check_update' })
    if (!checkedRelease) return
    const { version, available, downloadUrl } = checkedRelease
    if (!available) updateMessage(`暂无可用更新 · 最新稳定版 v${version}`)
    else if (downloadUrl) {
      updateMessage(`发现 v${version} · 下载到浏览器所在设备，不重启服务。`)
      $('downloadUpdateBtn').hidden = false
    } else updateMessage(`发现 v${version}，请前往发布页手动更新。`)
  } catch (err) {
    updateMessage(`检查失败：${err.message || err}`, true)
  } finally {
    $('checkUpdateBtn').disabled = false
  }
})

$('downloadUpdateBtn').addEventListener('click', () => {
  const { available, version, downloadUrl } = checkedRelease || {}
  if (!available || !/^\d+\.\d+\.\d+$/.test(version)) return
  const base = `https://github.com/MrCKR/pc-mcp/releases/download/v${version}/`
  if (![`${base}PC-MCP-${version}-x64.exe`, `${base}pc-mcp-${version}-linux-x86_64`].includes(downloadUrl)) return
  void window.pcMcp.invoke({ action: 'open_external', url: downloadUrl })
})

// Header & view toggles
$('lanInterface').addEventListener('change', e => {
  selectedAdapter = e.target.value
  renderLan(currentState)
})
$('lanShowAll').addEventListener('click', () => {
  showVirtual = !showVirtual
  selectedAdapter = ''
  renderLan(currentState)
})
$('lanToggle').addEventListener('change', async e => {
  pendingLan = e.target.checked
  const lanBinding = pendingLan ? JSON.parse($('lanInterface').value) : null
  render(currentState)
  await callAction({ action: 'save_settings', settings: { lanBinding } })
  pendingLan = null
  render(currentState)
})
$('enabledToggle').addEventListener('change', async e => {
  pendingMaster = e.target.checked
  pendingPublic = null // Ignore any earlier start / reconnect reply after a pause.
  render(currentState)
  await changeNetwork({ action: 'toggle_enabled', enabled: pendingMaster })
  pendingMaster = null
  render(currentState)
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

$('publicMode').addEventListener('change', async e => {
  if (!currentState || currentState.settings.tunnelMode !== 'none') return
  pendingMode = e.target.value
  render(currentState)
  await callAction({ action: 'save_settings', settings: { preferredTunnelMode: pendingMode } })
  pendingMode = ''
  render(currentState)
})

function publicOptions(mode) {
  const settings = { tunnelMode: mode, preferredTunnelMode: mode }
  if (mode === 'named') {
    if (manualNamedOpen) {
      settings.publicUrl = $('publicUrl').value.trim()
      settings.tunnelName = $('tunnelName').value.trim()
      if (!settings.publicUrl || !settings.tunnelName) throw new Error('请填写域名地址和 Tunnel ID 或 Token。')
      if (settings.tunnelName !== currentState.settings.tunnelName) settings.tunnelToken = ''
    } else {
      const saved = currentState.settings
      if (!saved.publicUrl || !(saved.tunnelName || saved.tunnelToken) || $('oneClickHostname').value.trim() !== extractHostname(saved.publicUrl)) {
        throw new Error('请先绑定域名，或使用手动配置。')
      }
    }
  } else if (mode === 'ngrok') {
    settings.ngrokAuthToken = $('ngrokAuthToken').value.trim()
    settings.ngrokDomain = $('ngrokDomain').value.trim()
    if (!settings.ngrokAuthToken) throw new Error('请先填写 ngrok Authtoken。')
  } else if (mode === 'custom') {
    settings.customPublicUrl = $('customPublicUrl').value.trim()
    settings.proxyPort = Number($('proxyPort').value)
    if (!settings.customPublicUrl || !$('proxyPort').value || !$('proxyPort').checkValidity()) throw new Error('请填写外部反代地址和有效的专用端口。')
    if (settings.proxyPort === currentState.settings.port) throw new Error('反代专用端口不能与本机端口相同。')
  }
  return settings
}

$('publicToggle').addEventListener('change', async e => {
  const enable = e.target.checked
  const mode = $('publicMode').value
  let settings
  try {
    settings = enable ? publicOptions(mode) : { tunnelMode: 'none', preferredTunnelMode: mode }
  } catch (err) {
    e.target.checked = false
    showToast(err.message, true)
    return
  }
  const savedFields = enable ? Object.keys(settings) : []
  if (enable && mode === 'named') savedFields.push('oneClickHostname')
  await changePublic({ enable, mode }, { action: 'save_settings', settings }, savedFields)
})

async function changeNetwork(payload, options = {}) {
  const next = await callAction(payload, options)
  if (options.current && !options.current()) return
  publicEpoch++
  if (!next?.settings) {
    render({ ...currentState, publicMcpUrl: '' })
    await callAction({ action: 'status' }, { current: options.current })
  }
}

// A stop can supersede a slow download, start or reconnect.
async function changePublic(request, payload, clearDirtyIds = []) {
  pendingPublic = request
  render(currentState)
  await changeNetwork(payload, {
    clearDirtyIds, checkTunnelStart: request.enable, current: () => pendingPublic === request,
  })
  if (pendingPublic !== request) return
  pendingPublic = null
  render(currentState)
}
$('proxyPort').addEventListener('input', renderProxyHint)
$('reconnectBtn').addEventListener('click', () => {
  if (pendingPublic || !currentState) return
  void changePublic({ enable: true, mode: currentState.settings.tunnelMode }, { action: 'tunnel_reconnect' })
})

$('toggleManualNamedBtn').addEventListener('click', () => {
  manualNamedOpen = true
  if (currentState) render(currentState)
})

$('backOneClickBtn').addEventListener('click', () => {
  manualNamedOpen = false
  if (currentState) render(currentState)
})

$('accessKey').addEventListener('input', () => dirtyFields.add('accessKey'))
$('accessKey').addEventListener('change', async () => {
  dirtyFields.delete('accessKey')
  savingKey = true
  setKeyVisibility(false)
  const res = await callAction({ action: 'save_settings', settings: { accessKey: $('accessKey').value } }, { successToast: '已保存' })
  if (!res && currentState) $('accessKey').value = currentState.settings.accessKey ?? ''
  savingKey = false
  renderConnection()
})

const profileLimits = { instanceName: 64, description: 500, customInstructions: 4000 }
const profileFields = Object.keys(profileLimits)
let originalProfile = {}
function updateProfileCounts() {
  for (const id of profileFields) {
    const count = Array.from($(id).value).length
    const over = count > profileLimits[id]
    $(id + 'Count').textContent = `${count} / ${profileLimits[id]}`
    $(id + 'Count').classList.toggle('invalid', over)
    $(id).setCustomValidity(over ? `最多 ${profileLimits[id]} 个字符` : '')
  }
  $('profileHint').textContent = '请勿填写密码或密钥'
  $('profileHint').classList.remove('invalid')
}
function openProfile() {
  if (!currentState) return
  if (revealKey) setKeyVisibility(false)
  for (const id of profileFields) {
    $(id).value = currentState.settings[id] ?? ''
    originalProfile[id] = $(id).value
  }
  updateProfileCounts()
  $('profileDialog').showModal()
  $('instanceName').focus()
}
for (const id of ['editProfile', 'editProfileSettings']) $(id).addEventListener('click', openProfile)
for (const id of ['closeProfile', 'cancelProfile']) $(id).addEventListener('click', () => $('profileDialog').close())
$('profileDialog').addEventListener('cancel', event => { if ($('saveProfile').disabled) event.preventDefault() })
$('profileForm').addEventListener('input', updateProfileCounts)
$('profileForm').addEventListener('submit', async event => {
  event.preventDefault()
  if (!currentState || $('saveProfile').disabled) return
  if (!$('instanceName').value.trim()) {
    $('instanceName').focus()
    $('profileHint').textContent = '请输入名称'
    $('profileHint').classList.add('invalid')
    return
  }
  const changed = profileFields.filter(id => $(id).value !== originalProfile[id])
  if (!changed.length) return $('profileDialog').close()
  const settings = Object.fromEntries(changed.map(id => [id, $(id).value]))
  const controls = [...$('profileForm').elements]
  for (const el of controls) el.disabled = true
  const epoch = publicEpoch
  try {
    const next = await window.pcMcp.invoke({ action: 'save_settings', settings })
    if (!next?.settings) throw new Error('未收到保存结果')
    if (epoch === publicEpoch) render(next)
    $('profileDialog').close()
    showToast('已保存，客户端重连后生效')
  } catch (err) {
    $('profileHint').textContent = err.message || '保存失败，请重试'
    $('profileHint').classList.add('invalid')
  } finally {
    for (const el of controls) el.disabled = false
  }
})

// Keep dirty protection across focus changes until the form is actually submitted!
for (const id of ['oneClickHostname', 'publicUrl', 'tunnelName', 'ngrokAuthToken', 'ngrokDomain', 'customPublicUrl', 'proxyPort', 'portInput', 'endpointPath', 'externalMcpsInput']) {
  const el = $(id)
  if (!el) continue
  el.addEventListener('input', () => dirtyFields.add(id))
}

for (const btn of document.querySelectorAll('[data-channel]')) {
  btn.addEventListener('click', () => {
    rememberChannel(btn.dataset.channel)
    if (!currentState) return
    renderTabs(currentState)
    renderConnection()
  })
  btn.addEventListener('keydown', e => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const next = e.key === 'Home' ? 'lan' : e.key === 'End' ? 'public' : btn.dataset.channel === 'lan' ? 'public' : 'lan'
    $(`${next}Tab`).focus()
    $(`${next}Tab`).click()
  })
}

$('showKeyBtn').addEventListener('click', () => setKeyVisibility(!revealKey))
window.addEventListener('blur', () => { if (revealKey) setKeyVisibility(false) })
document.addEventListener('visibilitychange', () => { if (document.hidden && revealKey) setKeyVisibility(false) })

function copyEndpoint(mode, item = activeEndpoint()) {
  if (!item) return
  const { label, url, directUrl } = item
  if (mode === 'json') {
    const headers = { Authorization: `Bearer ${currentState.settings.accessKey}` }
    const json = { mcpServers: { 'pc-mcp': { type: 'http', url, headers } } }
    void copyToClipboard(JSON.stringify(json, null, 2), `已复制${label} HTTP 配置（含密码）`)
  } else if (mode === 'direct' && directUrl) {
    void copyToClipboard(directUrl, `已复制${label}直连地址（含密码）`)
  } else {
    void copyToClipboard(url, `已复制${label}纯地址（不含密码）`)
  }
}

$('primaryUrl').addEventListener('click', () => copyEndpoint('direct'))
$('copyUrlBtn').addEventListener('click', () => copyEndpoint('direct'))
$('copyPlainBtn').addEventListener('click', () => copyEndpoint('plain'))
$('copyHttpJsonBtn').addEventListener('click', () => copyEndpoint('json'))

$('randomKeyBtn').addEventListener('click', async () => {
  dirtyFields.delete('accessKey')
  savingKey = true
  setKeyVisibility(false)
  await runButtonAction($('randomKeyBtn'), { action: 'regenerate_key' }, { successToast: '密码已更新' })
  savingKey = false
  renderConnection()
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
  showToast('正在绑定域名…')
  void runButtonAction($('oneClickNamedBtn'), {
    action: 'tunnel_setup_named',
    activate: false,
    hostname,
  }, {
    successToast: '域名已绑定，打开公网开关即可使用',
    clearDirtyIds: ['oneClickHostname', 'publicUrl', 'tunnelName'],
  })
  render(currentState)
})

$('installNgrokBtn').addEventListener('click', () => {
  showToast('正在下载 ngrok…')
  void runButtonAction($('installNgrokBtn'), { action: 'ngrok_install' }, { successToast: 'ngrok 已就绪' })
})

$('openNgrokDashBtn').addEventListener('click', () => {
  void window.pcMcp.invoke({ action: 'open_external', url: 'https://dashboard.ngrok.com/domains' })
})

$('openTsDownloadBtn').addEventListener('click', () => {
  void window.pcMcp.invoke({ action: 'open_external', url: 'https://tailscale.com/download' })
})

$('localFormat').addEventListener('change', () => { if (currentState) renderConnection() })
$('copyJsonBtn').addEventListener('click', async () => {
  if (!currentState) return
  if ($('localFormat').value === 'stdio') {
    await copyToClipboard(currentState.genericJsonSnippet, '已复制本机 stdio 配置')
  } else {
    copyEndpoint('json', { label: '本机', url: currentState.localUrl })
  }
})

$('saveAdvBtn').addEventListener('click', () => {
  void runButtonAction($('saveAdvBtn'), {
    action: 'save_settings',
    settings: {
      port: Number($('portInput').value),
      endpointPath: $('endpointPath').value,
      externalMcps: parseExternalMcps($('externalMcpsInput').value, currentState?.settings?.externalMcps),
    },
  }, {
    successToast: '已保存',
    clearDirtyIds: ['portInput', 'endpointPath', 'externalMcpsInput'],
  })
})

$('revokeAllBtn').addEventListener('click', () => {
  void runButtonAction($('revokeAllBtn'), { action: 'revoke_all_tokens' }, { successToast: '已清空授权' })
})

// Measure intrinsic content, not the current window height. This also lets a
// previously tall flyout shrink after switching tabs or stopping an endpoint.
if (!IS_WEB_CONSOLE) {
  const resize = new ResizeObserver(() => {
    const view = document.querySelector('.view:not([hidden])')
    if (!view) return
    const children = [...view.children].filter(el => !el.hidden)
    const style = getComputedStyle(view)
    const height = children.reduce((total, el) => total + el.getBoundingClientRect().height, 0)
      + parseFloat(style.rowGap) * Math.max(0, children.length - 1)
      + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom)
      + document.querySelector('.topbar').offsetHeight + document.querySelector('.footbar').offsetHeight + 2
    void window.pcMcp.invoke({ action: 'resize_panel', height })
  })
  for (const el of document.querySelectorAll('.view > *')) resize.observe(el)
  window.addEventListener('pagehide', () => resize.disconnect())
}

const stopStateSub = window.pcMcp.onState(state => render(state))
window.addEventListener('pagehide', () => {
  try { stopStateSub?.() } catch {}
})
void callAction({ action: 'status' })
