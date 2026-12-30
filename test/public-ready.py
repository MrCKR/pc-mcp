#!/usr/bin/env python3
"""Black-box readiness checks for a custom public reverse proxy.

Usage: python3 -I -B test/public-ready.py PATH_TO_PC_MCP [ignored ...]

The proxy in this test is a loopback-only HTTP reverse proxy.  It never opens
an external connection and it deliberately returns a forged probe response
before forwarding probes to the server's dedicated proxy listener.
"""

import http.client
import json
import runpy
import secrets
import sys
import tempfile
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from contextlib import suppress


ROOT = Path(__file__).resolve().parent
SMOKE = runpy.run_path(str(ROOT / 'native-smoke.py'), run_name='public_ready_helpers')
Failure = SMOKE['Failure']
check = SMOKE['check']
api = SMOKE['api']
child = SMOKE['child']
environment = SMOKE['environment']
free_port = SMOKE['free_port']
request = SMOKE['request']
wait_ready = SMOKE['wait_ready']
HOST = SMOKE['HOST']
ADMIN = SMOKE['ADMIN']
ENDPOINT = '/mcp'


class MockProxy:
    """Loopback reverse proxy with one intentionally forged probe reply."""

    def __init__(self, listen_port, upstream_port):
        self.listen_port = listen_port
        self.upstream_port = upstream_port
        self.phase = 'fake'
        self.fake_seen = threading.Event()
        self.normal_seen = threading.Event()
        self.alt_seen = threading.Event()
        self.delay_started = threading.Event()
        self.release_reply = threading.Event()
        self.reply_sent = threading.Event()
        self.followed = threading.Event()
        self.delay_next_probe = False
        self.credential_seen = threading.Event()
        self.nonces = []
        self.proofs = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            server_version = 'PC-MCP-test-proxy'
            sys_version = ''

            def log_message(self, *_args):
                return

            def do_POST(self):
                owner.handle(self)

            def do_GET(self):
                owner.handle(self)

        self.server = ThreadingHTTPServer((HOST, listen_port), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def start(self):
        self.thread.start()

    def close(self):
        self.release_reply.set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def _reply(self, handler, status, headers, body=b''):
        handler.send_response(status)
        sent = set()
        for key, value in headers:
            lower = key.lower()
            if lower in {'connection', 'keep-alive', 'proxy-authenticate',
                         'proxy-authorization', 'te', 'trailer',
                         'transfer-encoding', 'upgrade', 'content-length',
                         'server', 'date'}:
                continue
            if lower not in sent:
                handler.send_header(key, value)
                sent.add(lower)
        handler.send_header('Content-Length', str(len(body)))
        handler.end_headers()
        if body:
            handler.wfile.write(body)

    def handle(self, handler):
        # The public base has /office; only that prefix is removed.
        path = handler.path
        if path == '/redirect-destination':
            self.followed.set()
            self._reply(handler, 200, [])
            return
        if not path.startswith('/office'):
            self._reply(handler, 404, [], b'')
            return
        target = path[len('/office'):]
        if not target:
            target = '/'
        probe = handler.headers.get('X-PC-MCP-Probe', '')
        if probe:
            if any(handler.headers.get(name) for name in
                   ('Authorization', 'Cookie', 'Mcp-Session-Id', 'X-PC-MCP-Admin')) or '?' in path:
                self.credential_seen.set()
            self.nonces.append(probe)
            if self.phase == 'redirect':
                self._reply(handler, 307, [('Location', '/redirect-destination')])
                return
            if self.phase == 'fake':
                # This is a third-party-looking ordinary 401.  It is not sent
                # to the upstream and must never make the service publish.
                self.fake_seen.set()
                self._reply(handler, 401, [('X-PC-MCP-Proof', 'f' * 32)], b'')
                return
            self.normal_seen.set()
            if target == '/alt':
                self.alt_seen.set()
        length = int(handler.headers.get('Content-Length', '0') or '0')
        body = handler.rfile.read(length) if length else None
        headers = {}
        for key in ('Accept', 'Cache-Control', 'Content-Type', 'X-PC-MCP-Probe'):
            value = handler.headers.get(key)
            if value:
                headers[key] = value
        conn = None
        try:
            conn = http.client.HTTPConnection(HOST, self.upstream_port, timeout=3)
            conn.request(handler.command, target, body=body, headers=headers)
            with conn.getresponse() as response:
                data = response.read(2 * 1024 * 1024 + 1)
                proof = response.getheader('X-PC-MCP-Proof')
                if proof:
                    self.proofs.append(proof)
                if proof and self.delay_next_probe:
                    # Delay a *valid* old response, not an unverified request.
                    self.delay_next_probe = False
                    self.delay_started.set()
                    self.release_reply.wait(4)
                    with suppress(OSError):
                        self._reply(handler, response.status, response.getheaders(), data)
                    self.reply_sent.set()
                    return
                if len(data) > 2 * 1024 * 1024:
                    self._reply(handler, 502, [], b'')
                else:
                    self._reply(handler, response.status, response.getheaders(), data)
        except (OSError, http.client.HTTPException):
            self._reply(handler, 502, [], b'')
        finally:
            if conn is not None:
                with suppress(Exception):
                    conn.close()


def admin_auth(port, key):
    headers, _ = request(port, '/__admin/login', {'access_key': key}, form=True, status=302)
    cookie = headers.get('Set-Cookie', '').partition(';')[0]
    check(cookie, 'admin login cookie')
    auth = {'Cookie': cookie, 'X-PC-MCP-Admin': '1'}

    def action(name, **kwargs):
        return api(port, ADMIN, dict(action=name, **kwargs), headers=auth)

    return action


def public_endpoint(state):
    return next((item for item in state['httpEndpoints'] if item.get('id') == 'public'), None)


def hidden_fields(state, nonce_values, key):
    # The access key is intentionally present in authenticated settings status;
    # probe nonce/proof material must not appear in tunnel/readiness/audit data.
    visible = json.dumps({
        'tunnel': state.get('tunnel'),
        'readiness': state.get('tunnel', {}).get('readiness'),
        'auditLog': state.get('auditLog'),
    }, ensure_ascii=False)
    check(key not in visible, 'credential leaked into tunnel diagnostics')
    check(all(nonce not in visible for nonce in nonce_values), 'probe challenge leaked')
    check('ffffffffffffffffffffffffffffffff' not in visible, 'probe proof leaked')


def run(binary, root):
    data, work = root / 'data', root / 'work'
    data.mkdir()
    work.mkdir()
    env = environment(root, data)
    key = 'PC-' + secrets.token_hex(16).upper()
    name = 'public-ready-' + secrets.token_hex(5)
    port = free_port()
    internal_proxy = free_port(port)
    mock_port = free_port(internal_proxy)
    while mock_port == port:
        mock_port = free_port(internal_proxy)
    settings = dict(
        enabled=True, instanceName=name, accessKey=key, endpointPath=ENDPOINT,
        bindHost=HOST, port=port, proxyPort=internal_proxy, allowQueryKey=True,
        lanBinding=None, tunnelMode='none', preferredTunnelMode='custom',
        autoStart=False, externalMcps=[], customPublicUrl='',
    )
    (data / 'settings.json').write_text(json.dumps(settings), encoding='utf-8')
    public_base = f'http://{HOST}:{mock_port}/office'
    proxy = MockProxy(mock_port, internal_proxy)
    proxy.start()
    try:
        with child(binary, '--serve', root, env) as server:
            wait_ready(server, port, name)
            action = admin_auth(port, key)
            saved = action('save_settings', settings={
                'tunnelMode': 'custom', 'customPublicUrl': public_base,
                'proxyPort': internal_proxy,
            })
            check(saved['settings']['endpointPath'] == ENDPOINT, 'endpoint path changed unexpectedly')

            # The first probe is forged by the mock.  It must leave all public
            # links blank and expose a structured, Chinese readiness report.
            check(proxy.fake_seen.wait(3), 'initial readiness probe missing')
            deadline = time.monotonic() + 1.5
            while True:
                state = action('status')
                if state['tunnel']['readiness']['phase'] == 'retry' or time.monotonic() >= deadline:
                    break
                time.sleep(0.05)
            tunnel = state['tunnel']
            check(tunnel['status'] == 'checking', 'forged probe published address')
            readiness = tunnel['readiness']
            check(readiness['phase'] == 'retry' and readiness['retryIn'] == 2, 'forged result must retry')
            check(readiness['attempt'] == 1, 'initial readiness attempt')
            check(isinstance(readiness['retryIn'], int) and readiness['retryIn'] >= 0, 'readiness retryIn')
            check(isinstance(readiness['message'], str) and readiness['message'], 'readiness message')
            check(state['publicMcpUrl'] == '' and state['directKeyUrl'] == '', 'public link visible while checking')
            check(not state['connectUrl'] and not tunnel['dynamicUrl'] and not tunnel['quickUrl'], 'early copy target')
            public = public_endpoint(state)
            check(public and public['url'] == '' and public['directUrl'] == '', 'public endpoint visible while checking')
            hidden_fields(state, proxy.nonces, key)
            check(not proxy.credential_seen.is_set(), 'probe request carried credentials')

            # Let the dedicated listener answer the next forwarded probe.  The
            # worker must retry in the background (the first delay is 2 seconds).
            proxy.phase = 'normal'
            deadline = time.monotonic() + 6
            while time.monotonic() < deadline:
                state = action('status')
                if state['tunnel']['status'] == 'running':
                    break
                time.sleep(0.1)
            tunnel = state['tunnel']
            expected = public_base + ENDPOINT
            check(tunnel['status'] == 'running' and tunnel['readiness']['phase'] == 'ready',
                  'valid forwarded probe did not become ready')
            check(state['publicMcpUrl'] == expected, 'public MCP URL is incomplete')
            public = public_endpoint(state)
            check(public and public['url'] == expected and public['directUrl'].startswith(expected + '?'),
                  'public endpoint links')
            check(state['directKeyUrl'].startswith(expected + '?'), 'direct key URL')
            check(proxy.normal_seen.is_set(), 'probe was not forwarded to dedicated listener')
            check(not proxy.credential_seen.is_set(), 'probe request carried credentials')

            # An ordinary anonymous request is still a normal 401 and carries
            # no proof.  The proof is one-shot and only decorates a live probe.
            headers, _ = request(mock_port, '/office/mcp', {'jsonrpc': '2.0', 'id': 9, 'method': 'ping'}, status=401)
            check(headers.get('X-PC-MCP-Proof') is None, 'ordinary request received probe proof')

            # Reconnect, then change the endpoint while the old probe is held
            # in the mock.  A late old response must not revive /mcp.
            proxy.delay_next_probe = True
            reconnect = action('tunnel_reconnect')
            check(reconnect['settings']['tunnelMode'] == 'custom', 'custom reconnect mode')
            check(proxy.delay_started.wait(2), 'reconnect probe was not captured before endpoint change')
            changed = action('save_settings', settings={'endpointPath': '/alt'})
            check(changed['publicMcpUrl'] != expected, 'stale endpoint revived public URL')
            deadline = time.monotonic() + 4
            while time.monotonic() < deadline:
                state = action('status')
                if state['tunnel']['status'] == 'running' and state['tunnel']['readiness'].get('endpoint') == '/alt':
                    break
                time.sleep(0.1)
            check(state['tunnel']['status'] == 'running' and state['tunnel']['readiness']['phase'] == 'ready',
                  'endpoint change did not reverify')
            check(state['tunnel']['readiness']['endpoint'] == '/alt', 'readiness endpoint not updated')
            check(state['publicMcpUrl'] == public_base + '/alt', 'updated public MCP URL')
            check(proxy.alt_seen.is_set(), 'updated endpoint was not probed')
            proxy.release_reply.set()
            check(proxy.reply_sent.wait(2), 'late valid reply not exercised')
            check(action('status')['publicMcpUrl'] == public_base + '/alt', 'stale response published')
            check(not proxy.credential_seen.is_set(), 'probe request carried credentials')
            hidden_fields(state, proxy.nonces + proxy.proofs, key)
            check(len(proxy.nonces) == len(set(proxy.nonces)), 'challenge reused')
            proxy.phase='redirect'
            action('tunnel_reconnect')
            deadline=time.monotonic()+3
            while time.monotonic()<deadline:
                state=action('status')
                if (state['tunnel'].get('readiness') or {}).get('phase')=='retry':
                    break
                time.sleep(0.05)
            check(not proxy.followed.is_set() and not state['publicMcpUrl'] and
                  '重定向' in state['tunnel']['readiness']['message'], 'redirect must not be followed')
            off=action('save_settings',settings={'tunnelMode':'none'})
            check(off['tunnel']['status']=='stopped' and not off['publicMcpUrl'] and
                  off['tunnel']['readiness'] is None and server.poll() is None, 'stop during retry')
    finally:
        proxy.close()


if __name__ == '__main__':
    if len(sys.argv) < 2 or sys.version_info < (3, 11):
        sys.exit('usage: python3.11+ test/public-ready.py PATH_TO_PC_MCP')
    try:
        binary = Path(sys.argv[1]).resolve(strict=True)
        check(binary.is_file(), 'expected compiled executable')
        with tempfile.TemporaryDirectory(prefix='pc-mcp-public-ready-') as tmp:
            run(binary, Path(tmp).resolve())
        print('OK custom public readiness, forged-proof rejection, reconnect and endpoint invalidation')
    except Exception as exc:
        frames = [f'{f.name}:{f.lineno}' for f in traceback.extract_tb(exc.__traceback__)
                  if f.filename == __file__]
        reason = str(exc) if isinstance(exc, Failure) else type(exc).__name__
        sys.exit(f'FAIL {" > ".join(frames)}: {reason}')
