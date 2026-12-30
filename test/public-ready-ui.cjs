// Offline regression for the actual web renderer. No browser, network, or real credentials.
const assert = require('node:assert/strict')
const controls = new Map()
function el(id) {
  if (!controls.has(id)) controls.set(id, {
    id, dataset: {}, value: '', textContent: '', listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn },
    appendChild(child) { child.parentElement = this },
    checkValidity: () => true, setAttribute() {}, replaceChildren() {},
    classList: { toggle() {}, add() {}, remove() {} },
  })
  return controls.get(id)
}
const tabs = ['public', 'lan'].map(channel => {
  const tab = el(`${channel}Tab`)
  tab.dataset.channel = channel
  return tab
})
global.document = {
  getElementById: el, createElement: () => el('new'), addEventListener() {},
  querySelectorAll: selector => selector === '[data-channel]' ? tabs : [],
}
global.window = { addEventListener() {}, localStorage: { getItem: () => 'public' } }
const url = 'https://pc.example.invalid/mcp'
function state(phase, mode = 'quick') {
  return {
    settings: { enabled: true, bindHost: '127.0.0.1', port: 17880, tunnelMode: mode, allowQueryKey: true },
    running: true, localUrl: 'http://127.0.0.1:17880/mcp',
    // Deliberately include stale values. A checking result must still hide them.
    publicMcpUrl: url, httpEndpoints: [{ id: 'public', url, directUrl: url + '?key=fixture' }],
    tunnel: { mode, status: phase === 'ready' ? 'running' : 'checking', readiness: { phase, message: '测试探测' } },
  }
}
let poll, next = state('dns')
global.setInterval = fn => { poll = fn; return 1 }
global.fetch = async () => {
  const payload = next
  return { ok: true, status: 200, json: async () => payload }
}
const tick = () => new Promise(resolve => setImmediate(resolve))
function checkLinks(visible) {
  assert.equal(el('endpointBox').hidden, !visible)
  assert.equal(el('primaryUrl').textContent.includes(url), visible)
  for (const id of ['copyUrlBtn', 'copyPlainBtn', 'copyHttpJsonBtn']) assert.equal(el(id).disabled, !visible)
}
async function run() {
  require('../src/app/ui/renderer.js')
  await tick()
  for (const [phase, caption] of [['dns', '解析中'], ['service', '验证中'], ['retry', '待重试']]) {
    next = state(phase)
    await poll()
    assert.equal(el('publicTabState').textContent, caption)
    assert.equal(el('statusBadge').textContent, '公网' + caption)
    assert.ok(el('publicHint').textContent.includes('测试探测'))
    checkLinks(false)
  }
  next = state('ready', 'custom')
  await poll()
  checkLinks(true)
  assert.equal(el('reconnectBtn').textContent, '重新验证')
  let release
  next = new Promise(resolve => { release = resolve })
  const stale = poll()
  next = state('service', 'custom')
  el('reconnectBtn').listeners.click()
  checkLinks(false)
  await tick()
  release(state('ready', 'custom'))
  await stale
  checkLinks(false)
  assert.equal(el('publicTabState').textContent, '验证中')
  console.log('OK web readiness labels, copy gating and late response rejection')
}
run().catch(error => { console.error(error); process.exitCode = 1 })
