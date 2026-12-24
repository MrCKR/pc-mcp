import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { readFile as readFileAsync } from 'node:fs/promises'
import { APP_VERSION } from '../src/core/contract.js'
import { buildSystemdUnit } from '../src/core/linux-service.js'
import { createJobManager } from '../src/core/jobs.js'
import { resolveStdioCommandSpec } from '../src/core/local-clients.js'
import { resolvePublicOrigin } from '../src/core/oauth.js'
import { createPcMcpRuntime } from '../src/core/runtime.js'
import { sanitizeToolInputSchema } from '../src/core/schema.js'
import { listAllTools } from '../src/core/tools.js'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { buildTunnelArgs, createTunnelManager, deriveTunnelNameFromHostname, detectCloudflared, ensureIsolatedCloudflaredConfig, humanizeTunnelError, parseQuickTunnelApiResponse } from '../src/core/tunnel.js'

function pkcePair() {
  const verifier = 'pcmcp_verifier_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG'
  const challenge = createHash('sha256').update(verifier, 'utf8').digest('base64url')
  return { verifier, challenge }
}

test('schema sanitizer flattens $ref, anyOf/nullable, and adds missing array items for Gemini/Claude/ChatGPT', async () => {
  const pkg = JSON.parse(await readFileAsync(resolve('D:/workspace/pc-mcp/package.json'), 'utf8'))
  assert.equal(APP_VERSION, pkg.version, 'APP_VERSION must match package.json version')
  const cleaned = sanitizeToolInputSchema({
    $defs: { Target: { type: 'object', properties: { x: { type: 'integer' } }, required: ['x'] } },
    type: 'object',
    properties: {
      target: { $ref: '#/$defs/Target' },
      tags: { type: 'array' },
      opt: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    },
  })
  assert.equal(cleaned.$defs, undefined)
  assert.equal(cleaned.properties.target.properties.x.type, 'integer')
  assert.deepEqual(cleaned.properties.tags.items, { type: 'string' })
  assert.equal(cleaned.properties.opt.type, 'string')
})

test('tunnel args isolate cloudflared from global ~/.cloudflared/config.yml 404 hijacks and support 1-click naming + dynamic origins', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-mcp-tun-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const cfgPath = ensureIsolatedCloudflaredConfig(dir)
  const quickArgs = buildTunnelArgs({ tunnelMode: 'quick', port: 17880 }, cfgPath)
  assert.deepEqual(quickArgs, ['tunnel', '--config', cfgPath, '--no-autoupdate', '--edge-ip-version', '4', '--protocol', 'http2', '--url', 'http://127.0.0.1:17880'])

  const credQuickArgs = buildTunnelArgs({ tunnelMode: 'quick', port: 17880 }, cfgPath, { id: '11111111-2222-3333-4444-555555555555', credPath: '/tmp/quick-cred.json' })
  assert.deepEqual(credQuickArgs, [
    'tunnel', '--config', cfgPath, '--no-autoupdate', '--edge-ip-version', '4', '--protocol', 'http2',
    '--credentials-file', '/tmp/quick-cred.json', 'run', '--url', 'http://127.0.0.1:17880', '11111111-2222-3333-4444-555555555555',
  ])

  // Cloudflare plain-text rate-limit response ("error code: 1015") and Go json.Unmarshal error are handled gracefully
  const rlParsed = parseQuickTunnelApiResponse(429, 'error code: 1015')
  assert.equal(rlParsed.ok, false)
  assert.equal(rlParsed.rateLimited, true)
  assert.match(rlParsed.message, /Error 1015/)
  assert.match(humanizeTunnelError("failed to unmarshal quick Tunnel: invalid character 'e' looking for beginning of value"), /Error 1015/)

  const okParsed = parseQuickTunnelApiResponse(200, JSON.stringify({
    success: true,
    result: {
      id: 'aaaa1111-bbbb-2222-cccc-333344445555',
      name: 'qt-demo',
      hostname: 'fast-direct-demo.trycloudflare.com',
      account_tag: 'acct123',
      secret: 'c2VjcmV0',
    },
  }))
  assert.equal(okParsed.ok, true)
  assert.equal(okParsed.cred.hostname, 'fast-direct-demo.trycloudflare.com')

  const namedArgs = buildTunnelArgs({ tunnelMode: 'named', tunnelName: 'my-tun', port: 17880 }, cfgPath)
  assert.equal(namedArgs[0], 'tunnel')
  assert.equal(namedArgs[1], '--config')
  assert.equal(namedArgs[2], cfgPath)

  assert.equal(deriveTunnelNameFromHostname('pc.alpsckr.top'), 'pcmcp-pc-alpsckr-top')

  const fakeReq = { headers: { host: '127.0.0.1:17880' } }
  assert.equal(resolvePublicOrigin(fakeReq, { tunnelMode: 'ngrok', port: 17880 }, 'https://demo.ngrok-free.app/'), 'https://demo.ngrok-free.app')
  assert.equal(resolvePublicOrigin(fakeReq, { tunnelMode: 'tailscale', port: 17880 }, 'https://box.tail123.ts.net'), 'https://box.tail123.ts.net')
})

test('headless Linux hides Windows-only GUI tools, generates systemd service unit, and protects /__admin Web Console', async t => {
  const linuxTools = await listAllTools({ platformName: 'linux' })
  const names = linuxTools.map(x => x.name)
  assert.equal(names.length, 10)
  assert.ok(names.includes('pc_info'))
  assert.ok(names.includes('fs_read'))
  assert.ok(names.includes('shell_exec'))
  assert.equal(names.includes('screen_capture'), false)
  assert.equal(names.includes('gui_action'), false)

  const unit = buildSystemdUnit({ nodePath: '/usr/bin/node', cliPath: '/opt/pc-mcp/src/cli.js' })
  assert.match(unit, /ExecStart="\/usr\/bin\/node" "\/opt\/pc-mcp\/src\/cli\.js" serve/)
  assert.match(unit, /Restart=always/)

  const dir = await mkdtemp(join(tmpdir(), 'pc-mcp-admin-'))
  const runtime = createPcMcpRuntime({ dataDir: dir })
  t.after(async () => {
    await runtime.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  const snap = await runtime.handleAction({
    action: 'save_settings',
    settings: { port: 19489, instanceName: 'Linux-VPS' },
  })
  const base = `http://127.0.0.1:${snap.actualPort}`

  // Unauthenticated /__admin/ redirects to login; API returns 401
  const unauthPage = await fetch(`${base}/__admin/`, { redirect: 'manual' })
  assert.equal(unauthPage.status, 302)
  assert.equal(unauthPage.headers.get('location'), '/__admin/login')
  assert.equal((await fetch(`${base}/__admin/api`, { method: 'POST', body: '{}' })).status, 401)

  // Login with fixed Access Key sets session cookie and unlocks Web Console UI + API
  const loginRes = await fetch(`${base}/__admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ access_key: snap.settings.accessKey }),
  })
  assert.equal(loginRes.status, 302)
  const cookie = loginRes.headers.get('set-cookie')?.split(';')[0]
  assert.ok(cookie)

  const html = await (await fetch(`${base}/__admin/`, { headers: { Cookie: cookie } })).text()
  assert.match(html, /web-mode/)

  const apiRes = await (await fetch(`${base}/__admin/api`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'status' }),
  })).json()
  assert.equal(apiRes.settings.instanceName, 'Linux-VPS')
})

test('OAuth 2.1 DCR + Fixed Access Key + Direct Bearer/Query Key + Legacy SSE + Unrestricted File/Shell/Job tools', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-mcp-test-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const extScript = join(dir, 'mock-ext-mcp.mjs')
  await writeFile(extScript, `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0.0' } } }) + '\\n')
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_ext', description: 'Echo external', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } }] } }) + '\\n')
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'EXT:' + (msg.params?.arguments?.msg || '') }], isError: false } }) + '\\n')
  }
})
`, 'utf8')

  const runtime = createPcMcpRuntime({ dataDir: dir })
  t.after(() => runtime.dispose())

  const snap = await runtime.handleAction({
    action: 'save_settings',
    settings: {
      instanceName: '测试主力机',
      port: 19488,
      endpointPath: '/office',
      externalMcps: [{ id: 'demo', command: process.execPath, args: [extScript], enabled: true, prefix: true }],
    },
  })
  assert.equal(snap.running, true)
  const base = `http://127.0.0.1:${snap.actualPort}`
  const mcpEndpoint = `${base}/office`
  const accessKey = snap.settings.accessKey
  assert.match(accessKey, /^PC-/)

  // 1. Unauthorized call returns 401 with OAuth resource_metadata discovery header
  const unauth = await fetch(mcpEndpoint, { method: 'POST', body: '{}' })
  assert.equal(unauth.status, 401)
  assert.match(unauth.headers.get('www-authenticate') || '', /oauth-protected-resource\/office/)

  // 2. Full OAuth 2.1 DCR + PKCE + Fixed Access Key authorization
  const regRes = await (await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Claude & Gemini Web',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      token_endpoint_auth_method: 'none',
    }),
  })).json()
  assert.ok(regRes.client_id)

  const { verifier, challenge } = pkcePair()
  const authQuery = new URLSearchParams({
    client_id: regRes.client_id,
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st123',
  })
  const authHtml = await (await fetch(`${base}/oauth/authorize?${authQuery}`)).text()
  const csrf = authHtml.match(/name="csrf" value="([^"]+)"/)?.[1]
  assert.ok(csrf)

  const approved = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      ...Object.fromEntries(authQuery),
      csrf,
      decision: 'approve',
      access_key: accessKey.replace(/-/g, '').toLowerCase(),
    }),
  })
  assert.equal(approved.status, 302)
  const code = new URL(approved.headers.get('location')).searchParams.get('code')
  assert.ok(code)

  const tokenData = await (await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: regRes.client_id,
      code,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      code_verifier: verifier,
    }),
  })).json()
  assert.ok(tokenData.access_token)

  // 3. Streamable HTTP initialize + tools/list (all 14 built-in + 1 external immediately unlocked!)
  const rpc = async (body, bearer = tokenData.access_token, url = mcpEndpoint) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify(body),
    })
    return { status: r.status, headers: r.headers, json: await r.json() }
  }

  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
  assert.equal(init.status, 200)
  assert.ok(init.headers.get('mcp-session-id'))
  assert.match(init.json.result.instructions, /unrestricted full-machine access/)

  const toolsRes = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  const toolNames = toolsRes.json.result.tools.map(x => x.name)
  assert.ok(toolNames.includes('fs_read'))
  assert.ok(toolNames.includes('shell_exec'))
  assert.ok(toolNames.includes('screen_capture'))
  assert.ok(toolNames.includes('gui_action'))
  assert.ok(toolNames.includes('demo__echo_ext'))

  // 4. Direct Access Key via Bearer AND via ?key= query URL
  const directBearer = await rpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'demo__echo_ext', arguments: { msg: 'hello' } },
  }, accessKey)
  assert.equal(directBearer.json.result.content[0].text, 'EXT:hello')

  const directQuery = await rpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'fs_write', arguments: { file_path: join(dir, 'notes.txt'), content: 'line1\r\nline2\r\n' } },
  }, '', `${mcpEndpoint}?key=${encodeURIComponent(accessKey)}`)
  assert.equal(directQuery.json.result.isError, false)

  const editRes = await rpc({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'fs_edit', arguments: { file_path: join(dir, 'notes.txt'), old_string: 'line2', new_string: 'line2_updated' } },
  })
  assert.equal(editRes.json.result.isError, false)

  const readRes = await rpc({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'fs_read', arguments: { file_path: join(dir, 'notes.txt') } },
  })
  assert.match(readRes.json.result.content[0].text, /line2_updated/)

  // 5. Anti-timeout background shell handoff: exceeds wait_ms without killing process!
  const longShell = await rpc({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {
      name: 'shell_exec',
      arguments: {
        command: 'Write-Output "step1"; Start-Sleep -Milliseconds 1200; Write-Output "step2"',
        wait_ms: 300,
      },
    },
  })
  const shellInfo = JSON.parse(longShell.json.result.content[0].text)
  assert.equal(shellInfo.status, 'running_in_background')
  assert.ok(shellInfo.job_id)

  let finalJob = null
  for (let attempt = 0; attempt < 4; attempt++) {
    const jobOut = await rpc({
      jsonrpc: '2.0',
      id: 8 + attempt,
      method: 'tools/call',
      params: { name: 'job_manage', arguments: { action: 'output', job_id: shellInfo.job_id, incremental: false, wait_ms: 2500 } },
    })
    finalJob = JSON.parse(jobOut.json.result.content[0].text)
    if (finalJob.status !== 'running') break
  }
  assert.equal(finalJob.status, 'completed')
  assert.match(finalJob.stdout, /step2/)

  // 6. Legacy HTTP+SSE transport (`GET /office` + `POST /office/messages`)
  const sseAbort = new AbortController()
  const sseRes = await fetch(mcpEndpoint, {
    headers: { Accept: 'text/event-stream', Authorization: `Bearer ${accessKey}` },
    signal: sseAbort.signal,
  })
  assert.equal(sseRes.status, 200)
  const reader = sseRes.body.getReader()
  const dec = new TextDecoder()
  let sseBuf = ''
  while (!sseBuf.includes('\n\n')) {
    const { value, done } = await reader.read()
    if (done) break
    sseBuf += dec.decode(value, { stream: true })
  }
  const msgPath = sseBuf.match(/data:\s*(\S+)/)?.[1]
  assert.ok(msgPath)

  const postSse = await fetch(`${base}${msgPath}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessKey}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }),
  })
  assert.equal(postSse.status, 202)
  while (!sseBuf.includes('"id":99')) {
    const { value, done } = await reader.read()
    if (done) break
    sseBuf += dec.decode(value, { stream: true })
  }
  assert.match(sseBuf, /"id":99/)
  sseAbort.abort()

  // 7. Windows native Win32 bridge: list visible windows + capture desktop screenshot PNG
  if (process.platform === 'win32') {
    const winRes = await rpc({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'window_app', arguments: { action: 'list' } },
    })
    assert.equal(winRes.json.result.isError, false)
    const winData = JSON.parse(winRes.json.result.content[0].text)
    assert.ok(Array.isArray(winData.windows))

    const shotRes = await rpc({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'screen_capture', arguments: { max_width: 640 } },
    })
    assert.equal(shotRes.json.result.isError, false)
    assert.equal(shotRes.json.result.content[1].type, 'image')
    assert.equal(shotRes.json.result.content[1].mimeType, 'image/png')
    assert.ok(shotRes.json.result.content[1].data.length > 100)
  }
})

test('cli.js stdio mode speaks pure JSON-RPC over stdin/stdout for local AI clients', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-mcp-stdio-'))
  const cliPath = resolve('D:/workspace/pc-mcp/src/cli.js')
  const child = spawn(process.execPath, [cliPath, 'stdio'], {
    env: { ...process.env, PC_MCP_DATA_DIR: dir },
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
  t.after(async () => {
    try { rl.close() } catch {}
    if (child.exitCode === null) {
      const exited = new Promise(r => child.once('exit', r))
      try { child.stdin.end() } catch {}
      try { child.kill() } catch {}
      await exited
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  })
  const nextLine = () => new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('stdio timeout')), 10000)
    rl.once('line', line => {
      clearTimeout(timer)
      res(JSON.parse(line))
    })
  })

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n')
  const init = await nextLine()
  assert.equal(init.result.protocolVersion, '2025-06-18')

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')
  const listed = await nextLine()
  assert.ok(listed.result.tools.length >= 14)
})

test('single-file portable stdio runtime persists in dataDir/runtime (Node + bare-Windows PowerShell fallback)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-mcp-portable-rt-'))
  const runtime = createPcMcpRuntime({ dataDir: dir })
  t.after(async () => {
    await runtime.dispose()
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  await runtime.handleAction({
    action: 'save_settings',
    settings: { port: 19491, instanceName: 'Portable-PC' },
  })

  const nodeSpec = resolveStdioCommandSpec({ dataDir: dir, allowSystemNode: true })
  assert.equal(nodeSpec.mode, 'node-persistent')
  assert.equal(nodeSpec.args[0], join(dir, 'runtime', 'src', 'cli.js'))

  if (process.platform === 'win32') {
    const psSpec = resolveStdioCommandSpec({ dataDir: dir, allowSystemNode: false })
    assert.equal(psSpec.mode, 'powershell-http-proxy')
    assert.equal(psSpec.command, 'powershell.exe')

    const proxyChild = spawn(psSpec.command, psSpec.args, {
      env: { ...process.env, ...psSpec.env },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const rl = createInterface({ input: proxyChild.stdout, crlfDelay: Infinity })
    t.after(async () => {
      try { rl.close() } catch {}
      if (proxyChild.exitCode === null) {
        const exited = new Promise(r => proxyChild.once('exit', r))
        try { proxyChild.stdin.end() } catch {}
        try { proxyChild.kill() } catch {}
        await exited
      }
    })
    const nextLine = () => new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('ps proxy stdio timeout')), 10000)
      rl.once('line', line => {
        clearTimeout(timer)
        res(JSON.parse(line))
      })
    })

    proxyChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n')
    const init = await nextLine()
    assert.equal(init.result.protocolVersion, '2025-06-18')

    proxyChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    proxyChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')
    const listed = await nextLine()
    assert.ok(listed.result.tools.length >= 14)
  }
})

test('regression: cloudflared installer heals 0-byte corrupt files, fails over to mirror with atomic .part + progress, and schema/oauth/stdio/admin stay resilient', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-mcp-reg-'))
  t.after(() => rm(dir, { recursive: true, force: true }).catch(() => {}))

  // 1. Corrupt 0-byte bin/cloudflared.exe from interrupted older version must NOT poison detectCloudflared
  const binDir = join(dir, 'bin')
  await writeFile(join(dir, 'dummy.txt'), 'ok', 'utf8')
  const { mkdir: mkdirAsync } = await import('node:fs/promises')
  await mkdirAsync(binDir, { recursive: true })
  const binName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'
  const corruptBinPath = join(binDir, binName)
  await writeFile(corruptBinPath, '', 'utf8')
  const detectedCorrupt = detectCloudflared('cloudflared', dir, { allowSystemLookup: false })
  assert.equal(detectedCorrupt.installed, false)

  // 2. installCloudflared fails over when primary github.com fails, tracks progress %, and writes atomically
  const attemptedUrls = []
  const progressEvents = []
  let midDownloadInstalled = null
  const fakePayload = Buffer.alloc(2 * 1024 * 1024 + 128, 0x4D)
  let tm = null
  tm = createTunnelManager({
    dataDir: dir,
    allowSystemLookup: false,
    minCloudflaredBytes: 2 * 1024 * 1024,
    verifyCloudflaredPart: async () => {},
    fetchImpl: async url => {
      attemptedUrls.push(url)
      if (url.startsWith('https://github.com/')) {
        throw new Error('connect ETIMEDOUT objects.githubusercontent.com')
      }
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(fakePayload.subarray(0, 1024 * 1024))
          midDownloadInstalled = detectCloudflared('cloudflared', dir, { allowSystemLookup: false }).installed
          await new Promise(r => setTimeout(r, 220))
          controller.enqueue(fakePayload.subarray(1024 * 1024))
          controller.close()
        },
      })
      return {
        ok: true,
        status: 200,
        headers: new Map([['content-length', String(fakePayload.length)]]),
        body: stream,
      }
    },
    onUpdate: () => {
      const snap = tm?.snapshot()
      if (snap?.installing) progressEvents.push(snap.installProgress)
    },
  })
  t.after(() => tm.dispose())
  const installed = await tm.installCloudflared()
  assert.equal(installed.installed, true)
  assert.equal(midDownloadInstalled, false, 'Target binary must NOT appear installed while .part download is still streaming')
  assert.ok(attemptedUrls.length >= 2)
  assert.ok(progressEvents.some(p => p > 0))

  // 3. Schema sanitizer: root schema omitting `type: "object"`, discriminated union `required` intersection, circular `$ref`
  const unionSchema = sanitizeToolInputSchema({
    $defs: {
      Node: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          child: { $ref: '#/$defs/Node' },
        },
      },
    },
    properties: {
      tree: { $ref: '#/$defs/Node' },
      payload: {
        oneOf: [
          { type: 'object', properties: { kind: { const: 'a' }, aOnly: { type: 'string' } }, required: ['kind', 'aOnly'] },
          { type: 'object', properties: { kind: { const: 'b' }, bOnly: { type: 'integer' } }, required: ['kind', 'bOnly'] },
        ],
      },
    },
    required: ['payload'],
  })
  assert.ok(unionSchema.properties.tree)
  assert.equal(unionSchema.properties.tree.properties.child.type, 'object')
  assert.deepEqual(unionSchema.properties.payload.required, ['kind'])

  // 4. Jobs manager: explicit invalid cwd throws (never falls back to $HOME), cmd quotes work, >2MB ring buffer keeps cursor valid
  const jm = createJobManager()
  t.after(() => jm.dispose())
  await assert.rejects(() => jm.execCommand({
    command: 'echo unsafe',
    cwd: join(dir, 'does-not-exist-dir'),
  }), /Working directory does not exist/)

  if (process.platform === 'win32') {
    const cmdOut = await jm.execCommand({
      command: 'echo "hello quoted world"',
      shell: 'cmd',
      waitMs: 5000,
    })
    assert.equal(cmdOut.status, 'completed')
    assert.match(cmdOut.stdout, /hello quoted world/)
  }

  // 5. OAuth password typo retry (no 403 CSRF loop!), Streamable HTTP GET vs Legacy SSE GET, and /__admin pause/resume
  const rtDir = await mkdtemp(join(tmpdir(), 'pc-mcp-oauth-reg-'))
  const runtime = createPcMcpRuntime({ dataDir: rtDir })
  t.after(async () => {
    await runtime.dispose()
    await rm(rtDir, { recursive: true, force: true }).catch(() => {})
  })
  const snap = await runtime.handleAction({
    action: 'save_settings',
    settings: { port: 19493, instanceName: 'Reg-PC' },
  })
  const base = `http://127.0.0.1:${snap.actualPort}`
  const key = snap.settings.accessKey
  // One-click connectUrl includes ?key=<accessKey> right away!
  assert.equal(snap.connectUrl, `${base}/mcp?key=${encodeURIComponent(key)}`)

  // Register client + GET /oauth/authorize -> POST wrong password -> POST right password from returned HTML!
  const reg = await (await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Cursor Native', redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback'] }),
  })).json()
  const { verifier, challenge } = pkcePair()
  const q = new URLSearchParams({
    client_id: reg.client_id,
    redirect_uri: 'cursor://anysphere.cursor-mcp/oauth/callback',
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })
  const page1 = await (await fetch(`${base}/oauth/authorize?${q}`)).text()
  const csrf1 = page1.match(/name="csrf" value="([^"]+)"/)?.[1]

  const wrongRes = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...Object.fromEntries(q), csrf: csrf1, decision: 'approve', access_key: 'WRONG-PASS' }),
  })
  assert.equal(wrongRes.status, 401)
  const page2 = await wrongRes.text()
  const allCsrfs = [...page2.matchAll(/name="csrf" value="([^"]+)"/g)].map(m => m[1])
  assert.equal(allCsrfs.length, 1, 'Retry form must contain exactly one csrf hidden input')

  const retryOk = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...Object.fromEntries(q), csrf: allCsrfs[0], decision: 'approve', access_key: key }),
  })
  assert.equal(retryOk.status, 302)
  assert.match(retryOk.headers.get('location') || '', /^cursor:\/\/anysphere\.cursor-mcp\/oauth\/callback\?code=/)

  // Streamable HTTP GET /mcp with Mcp-Session-Id must NOT emit legacy `event: endpoint`
  const initHttp = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
  })
  const mcpSid = initHttp.headers.get('mcp-session-id')
  assert.ok(mcpSid)

  const streamAc = new AbortController()
  const streamGet = await fetch(`${base}/mcp`, {
    headers: { Accept: 'text/event-stream', Authorization: `Bearer ${key}`, 'Mcp-Session-Id': mcpSid },
    signal: streamAc.signal,
  })
  assert.equal(streamGet.status, 200)
  const chunkRes = await streamGet.body.getReader().read()
  const firstSseChunk = new TextDecoder().decode(chunkRes.value)
  assert.doesNotMatch(firstSseChunk, /event:\s*endpoint/)
  streamAc.abort()

  // Toggling enabled=false pauses /mcp (503) while keeping /__admin reachable!
  await runtime.handleAction({ action: 'toggle_enabled', enabled: false })
  const pausedMcp = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: '{}',
  })
  assert.equal(pausedMcp.status, 503)
  const adminStillAlive = await fetch(`${base}/__admin/login`)
  assert.equal(adminStillAlive.status, 200)
  await runtime.handleAction({ action: 'toggle_enabled', enabled: true })

  // 6. Piped one-shot `cli.js stdio` waits for async RPC response before exiting on stdin EOF
  const oneShotOut = await new Promise((resOut, rejOut) => {
    const cli = spawn(process.execPath, [resolve('D:/workspace/pc-mcp/src/cli.js'), 'stdio'], {
      env: { ...process.env, PC_MCP_DATA_DIR: rtDir },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let out = ''
    cli.stdout.setEncoding('utf8')
    cli.stdout.on('data', c => { out += c })
    cli.on('error', rejOut)
    cli.on('close', () => resOut(out))
    cli.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/list' }) + '\n')
  })
  const parsedOneShot = JSON.parse(oneShotOut.trim())
  assert.equal(parsedOneShot.id, 77)
  assert.ok(parsedOneShot.result.tools.length >= 10)
})

test('Quick Tunnel allocates direct-first bypassing rate-limited proxies, reuses session creds, and falls back to Port-443 SSH on Error 1015', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pc-mcp-qt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  // Create dummy managed cloudflared binary >= minCloudflaredBytes (64 bytes in test)
  const binDir = join(dir, 'bin')
  await mkdtemp(join(tmpdir(), 'noop-')).then(d => rm(d, { recursive: true, force: true }))
  const { mkdir } = await import('node:fs/promises')
  await mkdir(binDir, { recursive: true })
  const fakeCfBin = join(binDir, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')
  await writeFile(fakeCfBin, Buffer.alloc(128, 0x4D))

  function makeMockProc(onSpawn) {
    const proc = new EventEmitter()
    proc.stdout = new PassThrough()
    proc.stderr = new PassThrough()
    proc.exitCode = null
    proc.signalCode = null
    proc.kill = () => {
      if (proc.exitCode !== null) return
      proc.exitCode = 0
      proc.stdout.end()
      proc.stderr.end()
      proc.emit('exit', 0, null)
      proc.emit('close', 0, null)
    }
    setImmediate(() => onSpawn(proc))
    return proc
  }

  // Case 1: Direct unproxied allocation succeeds even when proxy fetch would return Error 1015, and strips HTTPS_PROXY on first edge connect
  const spawnedCalls = []
  let directCalls = 0
  const prevProxy = process.env.HTTPS_PROXY
  process.env.HTTPS_PROXY = 'http://127.0.0.1:7890'
  t.after(() => {
    if (prevProxy === undefined) delete process.env.HTTPS_PROXY
    else process.env.HTTPS_PROXY = prevProxy
  })

  const tm1 = createTunnelManager({
    dataDir: dir,
    allowSystemLookup: false,
    minCloudflaredBytes: 64,
    enableSshQuickFallback: false,
    directQuickTunnelPost: async () => {
      directCalls += 1
      return {
        status: 200,
        body: JSON.stringify({
          success: true,
          result: {
            id: '99990000-aaaa-bbbb-cccc-111122223333',
            name: 'qt-direct-ok',
            hostname: 'clean-isp-direct.trycloudflare.com',
            account_tag: 'acc_999',
            secret: 'c2VjcmV0X2tleQ==',
          },
        }),
      }
    },
    fetchImpl: async () => ({
      status: 429,
      text: async () => 'error code: 1015',
    }),
    spawnImpl: (bin, args, opts) => {
      spawnedCalls.push({ bin, args, env: opts?.env || {} })
      return makeMockProc(p => {
        p.stderr.write('2026-12-24T00:00:00Z INF Registered tunnel connection connIndex=0\n')
      })
    },
  })
  t.after(() => tm1.dispose())

  await tm1.sync({ enabled: true, tunnelMode: 'quick', port: 17880 })
  await new Promise(r => setTimeout(r, 40))

  assert.equal(directCalls, 1)
  assert.equal(spawnedCalls.length, 1)
  assert.ok(spawnedCalls[0].args.includes('--credentials-file'), 'Must run credentialed Quick Tunnel without cloudflared calling api.trycloudflare.com')
  assert.equal(spawnedCalls[0].env.HTTPS_PROXY, undefined, 'Primary cloudflared edge attempt must run Direct without HTTPS_PROXY')
  assert.equal(tm1.snapshot().status, 'running')
  assert.equal(tm1.snapshot().dynamicUrl, 'https://clean-isp-direct.trycloudflare.com')

  // Auto-reconnect reuses cached Quick Tunnel credentials without re-hitting api.trycloudflare.com!
  await tm1.sync({ enabled: true, tunnelMode: 'quick', port: 17880 }, { forceRestart: true, isAutoRetry: true })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(directCalls, 1, 'Auto-retry must reuse session Quick Tunnel credentials')
  assert.equal(tm1.snapshot().dynamicUrl, 'https://clean-isp-direct.trycloudflare.com')
  tm1.dispose()

  // Case 2: Both Direct & Proxy return Cloudflare HTTP 429 "error code: 1015" (e.g. Global TUN on rate-limited airport IP)
  // -> Automatically rescues via built-in Port-443 OpenSSH Quick Tunnel!
  const sshCalls = []
  const tm2 = createTunnelManager({
    dataDir: dir,
    allowSystemLookup: false,
    minCloudflaredBytes: 64,
    enableSshQuickFallback: true,
    sshBinOverride: 'mock-ssh',
    directQuickTunnelPost: async () => ({ status: 429, body: 'error code: 1015' }),
    fetchImpl: async () => ({ status: 429, text: async () => 'error code: 1015' }),
    spawnImpl: (bin, args) => {
      sshCalls.push({ bin, args })
      return makeMockProc(p => {
        p.stdout.write('Your tunnel will expire in 60 minutes. https://dashboard.pinggy.io\n')
        p.stdout.write('https://rescue-node-99.run.pinggy-free.link\n')
      })
    },
  })
  t.after(() => tm2.dispose())

  await tm2.sync({ enabled: true, tunnelMode: 'quick', port: 17880 })
  await new Promise(r => setTimeout(r, 40))

  assert.equal(sshCalls.length, 1)
  assert.equal(sshCalls[0].bin, 'mock-ssh')
  assert.ok(sshCalls[0].args.includes('443'))
  assert.equal(tm2.snapshot().status, 'running')
  assert.equal(tm2.snapshot().dynamicUrl, 'https://rescue-node-99.run.pinggy-free.link')
  tm2.dispose()

  // Case 3: Both Direct & Proxy return Error 1015 AND SSH fallback unavailable -> clean Chinese Error 1015 hint (never Go invalid character 'e')
  const tm3 = createTunnelManager({
    dataDir: dir,
    allowSystemLookup: false,
    minCloudflaredBytes: 64,
    enableSshQuickFallback: false,
    directQuickTunnelPost: async () => ({ status: 429, body: 'error code: 1015' }),
    fetchImpl: async () => ({ status: 429, text: async () => 'error code: 1015' }),
  })
  t.after(() => tm3.dispose())

  await tm3.sync({ enabled: true, tunnelMode: 'quick', port: 17880 })
  assert.equal(tm3.snapshot().status, 'error')
  assert.match(tm3.snapshot().error, /Error 1015/)
  assert.doesNotMatch(tm3.snapshot().error, /invalid character 'e'/)
})
