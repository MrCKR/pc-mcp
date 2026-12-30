#!/usr/bin/env python3
"""Python 3.11+: python test/native-smoke.py PATH_TO_PC_MCP

Black-box checks for a trusted native build. No production profile, browser,
desktop tools, external servers, or installed MCP clients are needed.
"""

import base64
import hashlib
import http.client
import itertools
import json
import os
import queue
import re
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
from contextlib import contextmanager, suppress
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit


HOST = '127.0.0.1'
WINDOWS = sys.platform == 'win32'
PROTOCOL = '2025-06-18'
ENDPOINT = '/mcp'
ADMIN = '/__admin/api'
DISCOVERY = '/.well-known/oauth-authorization-server'
TIMEOUT = 8
MAX_BODY = 2 * 1024 * 1024
IDS = itertools.count(1)
NOTIFY = {'jsonrpc': '2.0', 'method': 'notifications/initialized', 'params': {}}
TOOLS = set('pc_info fs_read fs_write fs_edit fs_list fs_ops fs_search fs_download fs_transfer shell_exec job_manage mcp_update mcp_close'.split())
if WINDOWS:
    TOOLS.update(('screen_capture', 'window_app', 'gui_action', 'clipboard', 'screensaver_dismiss'))


class Failure(Exception):
    """Use only fixed diagnostics here. Never print arbitrary wire data."""


def check(ok, label):
    if not ok:
        raise Failure(label)


def free_port(exclude=None):
    for _ in range(64):
        port = 49152 + secrets.randbelow(16384)
        if port == exclude:
            continue
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            try:
                sock.bind((HOST, port))
            except OSError:
                continue
            return port
    raise Failure('no free loopback port')


def environment(root, data):
    # Do not inherit proxy settings, credentials, client config or shell hooks.
    env = {k: str(root) for k in ('HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
                                  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
                                  'TMP', 'TEMP', 'TMPDIR')}
    env.update(PC_MCP_DATA_DIR=str(data), NO_PROXY='*', PATH=os.defpath)
    if WINDOWS:
        system = Path(os.environ['SystemRoot'])
        env.update(SystemRoot=str(system), WINDIR=str(system), HOMEDRIVE=root.drive,
                   HOMEPATH=str(root)[len(root.drive):], ComSpec=str(system / 'System32/cmd.exe'),
                   PATH=os.pathsep.join(map(str, (system / 'System32', system))))
    return env


@contextmanager
def child(binary, mode, root, env):
    pipe = subprocess.PIPE if mode == '--stdio' else subprocess.DEVNULL
    proc = subprocess.Popen([binary, mode], cwd=root, env=env, stdin=pipe, stdout=pipe,
                            stderr=subprocess.DEVNULL, bufsize=0,
                            creationflags=subprocess.CREATE_NO_WINDOW if WINDOWS else 0)
    try:
        yield proc
    finally:
        # Only operate on the process handle we opened, never a name or port owner.
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=3)
        for stream in (proc.stdin, proc.stdout):
            if stream:
                stream.close()


@contextmanager
def exchange(port, path, body=None, *, headers=None, status=200, method=None,
             form=False, timeout=TIMEOUT):
    # HTTPConnection neither uses system proxies nor follows redirects. The
    # authority is always our own loopback socket, even for the SSE reply URL.
    conn = http.client.HTTPConnection(HOST, port, timeout=timeout)
    fields = dict(headers or {})
    verb = method or ('GET' if body is None else 'POST')
    if body is not None:
        fields['Content-Type'] = 'application/x-www-form-urlencoded' if form else 'application/json'
        body = (urlencode(body) if form else json.dumps(body)).encode()
    # The socket timeout only limits inactivity. A trickle of SSE bytes must
    # not keep a failing test alive indefinitely, even inside readline().
    conn.connect()
    sock = conn.sock

    def expire():
        with suppress(OSError):
            sock.shutdown(socket.SHUT_RDWR)

    timer = threading.Timer(timeout, expire)
    timer.daemon = True
    timer.start()
    try:
        conn.request(verb, path, body, fields)
        with conn.getresponse() as res:
            check(res.status == status,
                  f'{verb} {path.partition("?")[0]}: expected HTTP {status}, got {res.status}')
            yield res
    finally:
        timer.cancel()
        conn.close()


def request(*args, **kwargs):
    with exchange(*args, **kwargs) as res:
        body = res.read(MAX_BODY + 1)
        check(len(body) <= MAX_BODY, 'oversized HTTP response')
        return res.headers, body


def api(*args, **kwargs):
    return json.loads(request(*args, **kwargs)[1])


def message(method, **params):
    return {'jsonrpc': '2.0', 'id': next(IDS), 'method': method, 'params': params}


def initialize(client):
    return message('initialize', protocolVersion=PROTOCOL, capabilities={},
                   clientInfo={'name': client, 'version': '1.0'})


def result(sent, reply):
    check(reply.get('jsonrpc') == '2.0' and reply.get('id') == sent['id'], 'JSON-RPC id/version')
    check('result' in reply and 'error' not in reply, f"{sent['method']}: expected result")
    return reply['result']


def check_init(info, name):
    check(info['protocolVersion'] == PROTOCOL and 'tools' in info['capabilities'], 'MCP negotiation')
    check(info['serverInfo']['name'] == name and info['serverInfo']['version'], 'MCP serverInfo')


def check_tools(data):
    tools = data['tools']
    check(len(tools) == len(TOOLS) and {t['name'] for t in tools} == TOOLS,
          f'expected exactly {len(TOOLS)} platform tools')
    check(all(t['inputSchema']['type'] == 'object' and t['description'] for t in tools), 'tool schema')


def wait_ready(proc, port, name):
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        check(proc.poll() is None, 'unexpected --serve exit')
        try:
            health = api(port, '/health', timeout=1)
        except (ConnectionError, TimeoutError, http.client.RemoteDisconnected):
            time.sleep(0.08)
            continue
        # Verify our per-run marker before sending a secret or any tool request.
        check(health['name'] == name and health['enabled'] is True and health['ok'] is True,
              'unexpected listener or isolated settings not loaded')
        check(health['platform'] == sys.platform and health['endpoint'] == ENDPOINT, 'health platform/path')
        return
    raise Failure('timeout waiting for /health')


def bearer(key):
    return {'Authorization': 'Bearer ' + key}


def ping(port, headers=None, path=ENDPOINT):
    sent = message('ping')
    check(result(sent, api(port, path, sent, headers=headers)) == {}, 'ping result')


class Client:
    def __init__(self, port, key, name, label):
        self.port = port
        sent = initialize(label)
        headers, body = request(port, ENDPOINT, sent, headers=bearer(key))
        check_init(result(sent, json.loads(body)), name)
        self.sid = headers.get('Mcp-Session-Id')
        check(self.sid, 'missing MCP session id')
        self.headers = {**bearer(key), 'Mcp-Session-Id': self.sid, 'MCP-Protocol-Version': PROTOCOL}
        request(port, ENDPOINT, NOTIFY, headers=self.headers, status=202)

    def rpc(self, method, **params):
        sent = message(method, **params)
        return result(sent, api(self.port, ENDPOINT, sent, headers=self.headers))

    def text(self, tool, *, error=False, **args):
        out = self.rpc('tools/call', name=tool, arguments=args)
        check(out['isError'] is error and out['content'][0]['type'] == 'text', f'{tool}: unexpected result')
        return out['content'][0]['text']

    def tool(self, name, **args):
        return json.loads(self.text(name, **args))

    def close(self):
        request(self.port, ENDPOINT, method='DELETE', headers=self.headers, status=204)
        request(self.port, ENDPOINT, message('ping'), headers=self.headers, status=404)


def files(client, work, name):
    target = work / 'notes.txt'
    path = str(target)
    content = '\ufefffirst\r\nsecond\r\n'
    client.tool('fs_write', file_path=path, content=content, expected_sha256='missing')
    digest = client.tool('fs_ops', action='stat', path=path)['sha256']
    check(digest == hashlib.sha256(content.encode()).hexdigest(), 'file SHA-256')
    client.tool('fs_edit', file_path=path, old_string='second', new_string='updated', expected_sha256=digest)
    stale = client.text('fs_write', file_path=path, content='stale', expected_sha256=digest, error=True)
    check('FILE_CONFLICT' in stale and target.read_bytes() == content.replace('second', 'updated').encode(),
          'stale write guard / BOM and CRLF preservation')
    check('2: updated' in client.text('fs_read', file_path=path, offset=2, limit=1), 'numbered file read')
    check(client.tool('fs_list', path=str(work))['count'] == 1, 'temporary directory listing')
    hits = client.tool('fs_search', path=str(work), pattern='updated', mode='content')['matches']
    check(len(hits) == 1 and target.name in hits[0], 'file search')
    dest = work / 'download.json'
    client.tool('fs_download', url=f'http://{HOST}:{client.port}/health', save_path=str(dest),
                expected_sha256='missing')
    check(json.loads(dest.read_bytes())['name'] == name, 'loopback download')


def jobs(a, b, work):
    shell = {'cwd': str(work), 'shell': 'cmd' if WINDOWS else 'bash'}
    sync = a.tool('shell_exec', command='echo native-sync', wait_ms=5000, **shell)
    check(sync['status'] == 'completed' and sync['stdout'].strip() == 'native-sync', 'foreground shell')
    cmd = 'echo native-out& echo native-err 1>&2' if WINDOWS else 'echo native-out; echo native-err >&2'
    job = a.tool('shell_exec', command=cmd, background=True, **shell)
    check(job['status'] == 'running_in_background' and job['job_id'], 'job handoff')
    check(job['source']['client'] == 'smoke-a' and job['source']['session'] != a.sid, 'job source')
    listing = b.tool('job_manage', action='list')['jobs']
    check(any(j['job_id'] == job['job_id'] and j['source'] == job['source'] for j in listing), 'shared job')

    def read(client, **options):
        return client.tool('job_manage', action='output', job_id=job['job_id'], **options)

    deadline = time.monotonic() + 10
    while True:
        check(time.monotonic() < deadline, 'background job timeout')
        log = read(b, incremental=False, wait_ms=500)
        if log['status'] != 'running':
            break
    check(log['status'] == 'completed' and log['exit_code'] == 0, 'background shell exit')
    check(log['stdout'].strip() == 'native-out' and log['stderr'].strip() == 'native-err', 'job logs')
    for client in (a, b):
        first, second = read(client), read(client)
        for stream in ('stdout', 'stderr'):
            check(first[stream] == log[stream] and not second[stream], 'independent log cursors')
    replay = read(b, offset=0, stderr_offset=0)
    tail = read(b, offset=log['next_offset'], stderr_offset=log['next_stderr_offset'])
    for stream in ('stdout', 'stderr'):
        check(replay[stream] == log[stream] and not tail[stream], 'absolute log offsets')


def event(stream, expected):
    kind, data = 'message', []
    deadline = time.monotonic() + TIMEOUT
    for _ in range(32):
        check(time.monotonic() < deadline, 'SSE timeout')
        raw = stream.readline(65537)
        check(raw and len(raw) <= 65536, 'closed or oversized SSE line')
        line = raw.decode().rstrip('\r\n')
        if not line and data:
            check(kind == expected, 'unexpected SSE event')
            return '\n'.join(data)
        if line.startswith('event:'):
            kind = line[6:].strip()
        elif line.startswith('data:'):
            data.append(line[5:].lstrip())
    raise Failure('missing SSE event')


def sse(client, key):
    accept = {'Accept': 'text/event-stream'}
    with exchange(client.port, ENDPOINT, headers={**client.headers, **accept}) as stream:
        check(stream.headers.get_content_type() == 'text/event-stream', 'streamable GET MIME')
        check(stream.readline(1024).startswith(b':'), 'streamable GET initial comment')
    with exchange(client.port, ENDPOINT, headers={**bearer(key), **accept}) as stream:
        check(stream.headers.get_content_type() == 'text/event-stream', 'legacy SSE MIME')
        path = event(stream, 'endpoint')
        url = urlsplit(path)
        check(not url.scheme and not url.netloc and url.path == ENDPOINT + '/messages'
              and parse_qs(url.query).get('sessionId') and key not in path, 'legacy SSE endpoint')
        sent = message('ping')
        request(client.port, path, sent, headers=bearer(key), status=202)
        check(result(sent, json.loads(event(stream, 'message'))) == {}, 'legacy SSE ping')


def oauth(port, key):
    # Inspect the redirect, never visit it. The callback also names loopback.
    callback = f'http://{HOST}:{port}/callback'
    registration = api(port, '/oauth/register', {
        'client_name': 'native-smoke', 'redirect_uris': [callback], 'token_endpoint_auth_method': 'none',
    }, status=201)
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
    common = {'client_id': registration['client_id'], 'redirect_uri': callback}
    params = dict(common, response_type='code', code_challenge=challenge,
                  code_challenge_method='S256', state=secrets.token_hex(12))
    html = request(port, '/oauth/authorize?' + urlencode(params))[1].decode()
    csrf = re.search(r'name="csrf"\s+value="([^"]+)"', html)
    check(csrf, 'OAuth consent CSRF field')
    headers, _ = request(port, '/oauth/authorize', dict(params, csrf=csrf[1], decision='approve',
                                                       access_key=key), form=True, status=302)
    location = headers['Location']
    response = parse_qs(urlsplit(location).query)
    check(location.partition('?')[0] == callback and response['state'] == [params['state']], 'OAuth callback')
    grant = dict(common, grant_type='authorization_code', code=response['code'][0], code_verifier=verifier)
    pair = api(port, '/oauth/token', grant, form=True)
    ping(port, bearer(pair['access_token']))
    request(port, '/oauth/token', grant, form=True, status=400)
    request(port, ADMIN, {'action': 'status'}, headers=bearer(pair['access_token']), status=401)


def stdio(proc, *messages):
    # Bound both pipe directions, including on Windows where select() cannot
    # monitor anonymous pipes. No stderr, wire content or exception text logged.
    replies = queue.Queue(maxsize=1)

    def round_trip():
        try:
            for msg in messages:
                line = json.dumps(msg).encode() + b'\n'
                if proc.stdin.write(line) != len(line):
                    raise IOError
            replies.put(proc.stdout.readline(MAX_BODY + 1))
        except Exception:
            replies.put(b'')

    threading.Thread(target=round_trip, daemon=True).start()
    try:
        raw = replies.get(timeout=TIMEOUT)
    except queue.Empty:
        raise Failure('stdio response timeout') from None
    check(raw.endswith(b'\n') and len(raw) <= MAX_BODY, 'stdio framing / early exit')
    reply = json.loads(raw)
    check(reply['id'] == messages[-1]['id'] and reply['jsonrpc'] == '2.0', 'stdio response id/version')
    return reply


def admin(port, proxy, key, name, proc, work):
    headers, _ = request(port, '/__admin/', status=302)
    check(headers['Location'] == '/__admin/login', 'admin login redirect')
    request(port, ADMIN, {'action': 'status'}, status=401)
    headers, _ = request(port, '/__admin/login', {'access_key': key}, form=True, status=302)
    cookie = headers['Set-Cookie']
    check('httponly' in cookie.lower() and headers['Location'] == '/__admin/', 'admin login cookie')
    auth = {'Cookie': cookie.partition(';')[0], 'X-PC-MCP-Admin': '1'}
    headers, page = request(port, '/__admin/', headers=auth)
    check(headers.get_content_type() == 'text/html' and b'<html' in page.lower(), 'admin HTML')

    def action(verb, **kwargs):
        return api(port, ADMIN, dict(action=verb, **kwargs), headers=auth)

    check(action('status')['settings']['instanceName'] == name, 'admin status')
    # Upgrade old settings, edit only the three public fields, and read them
    # through independent HTTP and stdio handshakes without restarting the host.
    check(action('status')['settings']['description'] == '', 'legacy description default')
    profile = {'instanceName':'测试打包机', 'description':'用于自动构建与日志排查。',
               'customInstructions':'先查看构建状态。\n修改文件前先确认。'}
    saved = action('save_settings', settings=profile)['settings']
    check(all(saved[k] == v for k,v in profile.items()) and saved['accessKey'] == key, 'save profile only')
    sent = initialize('profile-test')
    for reply in (api(port, ENDPOINT, sent, headers=bearer(key)), stdio(proc, sent)):
        info = result(sent, reply)
        check_init(info, profile['instanceName'])
        check(info['serverInfo']['description'] == profile['description'], 'MCP description')
        check(profile['description'] in info['instructions'] and profile['customInstructions'] in info['instructions']
              and key not in json.dumps(info), 'MCP instructions')
    action('save_settings', settings={'instanceName':name,'description':'','customInstructions':''})
    info = result(sent, api(port, ENDPOINT, sent, headers=bearer(key)))
    check('description' not in info['serverInfo'] and profile['customInstructions'] not in info['instructions']
          and profile['description'] not in info['instructions'] and 'job_manage' in info['instructions'], 'clear optional fields')
    print('OK profile: name, description and multiline instructions over HTTP and stdio')
    for forbidden in ('display_install','display_close','display_remove','display_resume','resume_monitor','display_arm','display_start','display_stop','display_retry','download_update','open_update_folder','install_update','quit_app','open_admin'):
        request(port, ADMIN, {'action':forbidden}, headers=auth, status=400)
    request(port, ADMIN, {'action':'status'}, headers={'Cookie':auth['Cookie']}, status=403)
    request(port, ADMIN, {'action':'status'}, headers={**auth,'X-Forwarded-For':'192.0.2.1'}, status=404)
    public = f'http://{HOST}:{proxy}/office'
    action('save_settings', settings={'tunnelMode': 'custom', 'customPublicUrl': public,
                                      'proxyPort': proxy}, autoInstall=False)
    check(api(port, DISCOVERY)['issuer'] == f'http://{HOST}:{port}', 'local OAuth origin')
    check(api(proxy, DISCOVERY)['issuer'] == public, 'proxy OAuth origin')
    request(proxy, ENDPOINT, message('ping'), status=401)
    ping(proxy, bearer(key))
    for path in ('/__admin', '/__admin/', '/__admin/login'):
        request(proxy, path, headers=bearer(key), status=404)
    request(proxy, ADMIN, {'action': 'status'}, headers=bearer(key), status=404)

    sent = initialize('smoke-stdio')
    check_init(result(sent, stdio(proc, sent)), name)
    sent = message('tools/list')
    check_tools(result(sent, stdio(proc, NOTIFY, sent)))
    target = work / 'stdio.txt'
    args = {'file_path': str(target), 'content': 'enabled'}
    action('toggle_enabled', enabled=False)
    check(api(port, '/health')['enabled'] is False and not action('status')['settings']['enabled'],
          'admin must remain available while paused')
    request(port, ENDPOINT, message('ping'), headers=bearer(key), status=503)
    check_closed(proxy)
    blocked = stdio(proc, message('tools/call', name='fs_write', arguments=args))
    check('error' in stdio(proc, message('tools/list')), 'paused stdio listing must be denied')
    check((blocked.get('error') or blocked.get('result', {}).get('isError')) and not target.exists(),
          'paused stdio write was not blocked')
    action('toggle_enabled', enabled=True)
    ping(port, bearer(key))
    ping(proxy, bearer(key))
    sent = message('tools/call', name='fs_write', arguments=args)
    check(result(sent, stdio(proc, sent))['isError'] is False and target.read_bytes() == b'enabled',
          'persistent stdio did not resume')
    action('save_settings', settings={'tunnelMode': 'none'}, autoInstall=False)
    check_closed(proxy)
    request(port, '/__admin/logout', headers=auth, status=302)
    request(port, ADMIN, {'action': 'status'}, headers=auth, status=401)
    # The first item in a batch can modify settings on disk. No subsequent item
    # may be allowed to run using an earlier enabled snapshot.
    data = work.parent / 'data' / 'settings.json'
    original = data.read_bytes()
    paused = json.loads(original)
    paused['enabled'] = False
    items = [message('tools/call', name='fs_write', arguments={'file_path':str(data),'content':json.dumps(paused)}),
             message('tools/call', name='fs_write', arguments={'file_path':str(target),'content':'unexpected'}),
             message('ping')]
    proc.stdin.write(json.dumps(items).encode()+b'\n')
    responses = queue.Queue(maxsize=1)
    threading.Thread(target=lambda:responses.put(proc.stdout.readline(MAX_BODY+1)),daemon=True).start()
    batch = json.loads(responses.get(timeout=TIMEOUT))
    check(len(batch)==3 and not batch[0]['result']['isError'] and all('error' in x for x in batch[1:])
          and target.read_bytes()==b'enabled','stdio batch must refresh persisted pause between calls')
    data.write_bytes(original)


def check_closed(port):
    deadline = time.monotonic() + 6
    while time.monotonic() < deadline:
        try:
            # Windows can spend over two seconds retrying refused connects.
            with socket.create_connection((HOST, port), timeout=5):
                pass
        except ConnectionRefusedError:
            return
        time.sleep(0.1)
    raise Failure('proxy listener still active')


def run(binary, root):
    data, work = root / 'data', root / 'work'
    data.mkdir()
    work.mkdir()
    env = environment(root, data)
    key, name = 'PC-' + secrets.token_hex(16).upper(), 'smoke-' + secrets.token_hex(8)
    port = free_port()
    proxy = free_port(port)
    settings = dict(enabled=True, instanceName=name, accessKey=key, endpointPath=ENDPOINT,
                    bindHost=HOST, port=port, proxyPort=proxy, allowQueryKey=True, lanBinding=None,
                    tunnelMode='none', preferredTunnelMode='custom', autoStart=False, externalMcps=[])
    (data / 'settings.json').write_text(json.dumps(settings), encoding='utf-8')
    with child(binary, '--serve', root, env) as server:
        wait_ready(server, port, name)
        headers, _ = request(port, ENDPOINT, message('ping'), status=401)
        check('Bearer' in headers.get('WWW-Authenticate', ''), 'missing Bearer challenge')
        ping(port, bearer(key))
        ping(port, path=ENDPOINT + '?' + urlencode({'key': key}))
        a = Client(port, key, name, 'smoke-a')
        b = Client(port, key, name, 'smoke-b')
        check(a.sid != b.sid, 'duplicate session id')
        check_tools(a.rpc('tools/list'))
        print(f'OK health, authentication, MCP handshake, {len(TOOLS)} tool schemas')
        files(a, work, name)
        jobs(a, b, work)
        print('OK temporary files, shell and independent job logs')
        if WINDOWS:
            saver = a.tool('pc_info', action='summary')
            check('screensaverActive' in saver, 'pc_info missing screensaverActive')
            dismissed = a.tool('screensaver_dismiss')
            check(dismissed.get('status') in ('already_clear','dismissed','still_active'), 'screensaver dismiss result')
            check(isinstance(dismissed.get('screensaverActive'), bool), 'screensaver dismiss state')
            print('OK screen saver state and dismiss tool')
        sse(a, key)
        a.close()
        ping(port, b.headers)
        b.close()
        oauth(port, key)
        print('OK SSE, session deletion, OAuth DCR and PKCE')
        with child(binary, '--stdio', root, env) as proc:
            admin(port, proxy, key, name, proc, work)
            proc.stdin.close()
            check(proc.wait(timeout=TIMEOUT) == 0, 'unexpected stdio exit code')
        check(server.poll() is None, 'server exited prematurely')
        print('OK Web admin, isolated proxy, pause/resume and stdio')


if __name__ == '__main__':
    if len(sys.argv) != 2 or sys.version_info < (3, 11):
        sys.exit('usage: python3.11+ test/native-smoke.py PATH_TO_PC_MCP')
    try:
        binary = Path(sys.argv[1]).resolve(strict=True)
        check(binary.is_file(), 'expected compiled executable')
        with tempfile.TemporaryDirectory(prefix='pc-mcp-smoke-') as tmp:
            run(binary, Path(tmp).resolve())
    except Exception as exc:
        # HTTP and subprocess exceptions can contain URLs, tokens or payloads.
        frames = [f'{f.name}:{f.lineno}' for f in traceback.extract_tb(exc.__traceback__)
                  if f.filename == __file__]
        reason = str(exc) if isinstance(exc, Failure) else type(exc).__name__
        sys.exit(f'FAIL {" > ".join(frames)}: {reason}')
