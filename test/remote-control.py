#!/usr/bin/env python3
"""Python 3.11+: python -I -B test/remote-control.py PATH_TO_PC_MCP

Loopback-only checks for the remote-control MCP tools.  The native smoke
helpers are loaded with runpy so this test uses the same isolated settings,
HTTP framing and MCP session handling without changing native-smoke.py.
"""

import hashlib
import http.client
import json
import runpy
import secrets
import sys
import tempfile
import time
from pathlib import Path


SMOKE = runpy.run_path(str(Path(__file__).with_name('native-smoke.py')))
Failure = SMOKE['Failure']
Client = SMOKE['Client']
ADMIN = SMOKE['ADMIN']
ENDPOINT = SMOKE['ENDPOINT']
HOST = SMOKE['HOST']
TIMEOUT = SMOKE['TIMEOUT']
api = SMOKE['api']
bearer = SMOKE['bearer']
check = SMOKE['check']
child = SMOKE['child']
environment = SMOKE['environment']
free_port = SMOKE['free_port']
message = SMOKE['message']
request = SMOKE['request']
stdio = SMOKE['stdio']
wait_ready = SMOKE['wait_ready']
check_closed = SMOKE['check_closed']


VIRTUAL_NIC = {
    'name': 'test-nic',
    'address': '192.168.253.254',
    'netmask': '255.255.255.0',
}


def wait_proxy(port, key):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        try:
            sent = message('ping')
            result = api(port, ENDPOINT, sent, headers=bearer(key))
            if result.get('result') == {}:
                return
        except (ConnectionError, TimeoutError, OSError, http.client.HTTPException,
                KeyError, TypeError, ValueError):
            pass
        time.sleep(0.08)
    raise Failure('proxy did not become ready')


def admin_login(port, key):
    headers, _ = request(port, '/__admin/login', {'access_key': key}, form=True, status=302)
    cookie = headers.get('Set-Cookie', '')
    check(cookie, 'admin login cookie')
    auth = {'Cookie': cookie.partition(';')[0], 'X-PC-MCP-Admin': '1'}

    def action(verb, **kwargs):
        return api(port, ADMIN, dict(action=verb, **kwargs), headers=auth)

    return auth, action


def settings(action):
    status = action('status')
    check(isinstance(status.get('settings'), dict), 'admin status settings')
    return status['settings']


def wait_setting(action, predicate, label):
    deadline = time.monotonic() + 6
    while time.monotonic() < deadline:
        try:
            current = settings(action)
            if predicate(current):
                return current
        except (ConnectionError, TimeoutError, OSError, http.client.HTTPException,
                KeyError, TypeError, ValueError):
            pass
        time.sleep(0.08)
    raise Failure(label)


def close_result(client, target):
    result = client.tool('mcp_close', target=target)
    check(result.get('status') == 'accepted' and result.get('target') == target
          and result.get('delay_ms') == 1000 and isinstance(result.get('may_disconnect'), bool),
          'mcp_close accepted result')
    return result


def close_error(client, target, **extra):
    text = client.text('mcp_close', target=target, error=True, **extra)
    check(isinstance(text, str) and text, 'mcp_close rejection')
    return text


def status_tool(client, key):
    result = client.tool('mcp_update', action='status')
    check(result.get('status') == 'idle' and isinstance(result.get('current_version'), str)
          and 'supported' in result, 'mcp_update idle status')
    encoded = json.dumps(result, ensure_ascii=True)
    check(key not in encoded and 'accessKey' not in encoded and 'tunnelToken' not in encoded,
          'mcp_update status leaked secret')
    schema = next(t for t in client.rpc('tools/list')['tools'] if t['name'] == 'mcp_update')
    allowed = set(schema['inputSchema']['properties']['action']['enum'])
    expected = {'status', 'check'}
    if SMOKE['WINDOWS']:
        expected.update(('download', 'install', 'auto'))
    check(allowed == expected, 'platform update schema')
    for args in ({'action':'auto', 'url':'https://example.invalid'}, {'action':'download','path':'fake'},
                 {'action':'install','confirmation_id':'invalid'}, {'action':'start'}, {'action':'auto','confirmation_id':'0'*32}):
        client.text('mcp_update', error=True, **args)
    if not SMOKE['WINDOWS']:
        for act in ('download','install','auto'):
            client.text('mcp_update', error=True, action=act)


def reject_boundaries(client, port, key, action, original, binary, root, env):
    close_error(client, 'all')
    close_error(client, 'lan', unexpected=True)
    text = client.text('mcp_update', action='status', address='https://example.invalid', error=True)
    check(text, 'mcp_update illegal address accepted')

    # An authenticated but sessionless request must not change settings.
    sent = message('tools/call', name='mcp_close', arguments={'target': 'lan'})
    reply = api(port, ENDPOINT, sent, headers=bearer(key))
    check(reply.get('result', {}).get('isError') is True, 'no-session close was accepted')
    check(settings(action) == original, 'no-session request changed settings')

    # A pure stdio invocation is intentionally not a remote-control authority.
    with child(binary, '--stdio', root, env) as proc:
        raw = stdio(proc, message('tools/call', name='mcp_close', arguments={'target': 'lan'}))
        proc.stdin.close()
        check(proc.wait(timeout=TIMEOUT) == 0, 'stdio failed')
    check(raw.get('result', {}).get('isError') is True, 'stdio close was accepted')
    check(settings(action) == original, 'stdio request changed settings')

    # A notification must not mutate state, and a mixed batch must reject the
    # change rather than applying an earlier item from the same HTTP request.
    request(port, ENDPOINT,
            {'jsonrpc': '2.0', 'method': 'tools/call',
             'params': {'name': 'mcp_close', 'arguments': {'target': 'lan'}}},
            headers=client.headers, status=202)
    time.sleep(1.15)
    check(settings(action) == original, 'notification changed settings')
    notice = {'jsonrpc': '2.0', 'method': 'notifications/initialized', 'params': {}}
    change = message('tools/call', name='mcp_close', arguments={'target': 'lan'})
    headers, body = request(port, ENDPOINT, [notice, change], headers=client.headers, status=200)
    del headers
    batch = json.loads(body)
    check(isinstance(batch, list) and batch and
          all(item.get('result', {}).get('isError') is True or 'error' in item for item in batch),
          'mixed batch close was accepted')
    check(settings(action) == original, 'mixed batch changed settings')


def run(binary_path, root):
    data, work = root / 'data', root / 'work'
    data.mkdir()
    work.mkdir()
    env = environment(root, data)
    key = 'PC-' + secrets.token_hex(16).upper()
    name = 'remote-' + secrets.token_hex(8)
    port = free_port()
    proxy = free_port(port)
    public = f'http://{HOST}:{proxy}/public'
    settings_json = dict(
        enabled=True,
        instanceName=name,
        accessKey=key,
        endpointPath=ENDPOINT,
        bindHost=HOST,
        port=port,
        proxyPort=proxy,
        allowQueryKey=True,
        lanBinding=VIRTUAL_NIC,
        tunnelMode='custom',
        preferredTunnelMode='custom',
        customPublicUrl=public,
        autoStart=False,
        externalMcps=[],
    )
    (data / 'settings.json').write_text(json.dumps(settings_json), encoding='utf-8')

    with child(binary_path, '--serve', root, env) as server:
        wait_ready(server, port, name)
        wait_proxy(proxy, key)
        local = Client(port, key, name, 'remote-local')
        public_client = Client(proxy, key, name, 'remote-public')
        tools = {item['name'] for item in local.rpc('tools/list')['tools']}
        check({'mcp_close', 'mcp_update'} <= tools, 'remote-control tools missing')
        _, admin = admin_login(port, key)
        original = settings(admin).copy()
        status_tool(local, key)
        reject_boundaries(local, port, key, admin, original, binary_path, root, env)
        check(settings(admin) == original, 'boundary checks did not preserve settings')
        print('OK remote tools, idle update status, strict argument and authority rejection')

        # LAN close changes only lanBinding and is delayed by one second.
        accepted_at = time.monotonic()
        close_result(local, 'lan')
        time.sleep(0.15)
        check(settings(admin)['lanBinding'] == VIRTUAL_NIC, 'LAN close applied before delay')
        wait_setting(admin, lambda c: c.get('lanBinding') is None, 'LAN close did not apply')
        check(time.monotonic() - accepted_at < 5, 'LAN close response delayed')
        current = settings(admin)
        check(current.get('enabled') is True and current.get('tunnelMode') == 'custom',
              'LAN close changed another switch')
        check(json.loads((data / 'settings.json').read_text(encoding='utf-8'))['lanBinding'] is None,
              'LAN close was not persisted')
        admin('save_settings', settings={'lanBinding': VIRTUAL_NIC}, autoInstall=False)
        wait_setting(admin, lambda c: c.get('lanBinding') == VIRTUAL_NIC, 'LAN recovery failed')
        print('OK delayed LAN close, independent public/master switches, persistent recovery')

        # Exercise the separate SSE response channel. A stale close must not
        # undo an intervening operator action during its grace period.
        with SMOKE['exchange'](port, ENDPOINT, headers={**bearer(key),'Accept':'text/event-stream'}) as stream:
            url=SMOKE['event'](stream,'endpoint')
            sent=message('tools/call',name='mcp_close',arguments={'target':'lan'})
            request(port,url,sent,headers=bearer(key),status=202)
            reply=SMOKE['result'](sent,json.loads(SMOKE['event'](stream,'message')))
            check(json.loads(reply['content'][0]['text'])['status']=='accepted','SSE acceptance')
            check(settings(admin)['lanBinding']==VIRTUAL_NIC,'SSE closed before delivery')
            admin('save_settings', settings={'allowQueryKey': False})
            time.sleep(1.2)
            check(settings(admin)['lanBinding']==VIRTUAL_NIC,'stale SSE operation applied')
        admin('save_settings', settings={'allowQueryKey': True})
        local=Client(port,key,name,'remote-local')
        public_client=Client(proxy,key,name,'remote-public')
        # Wait for a line of input; no wall clock race or external utility.
        command = 'set /p value=' if SMOKE['WINDOWS'] else 'read -r value'
        job=local.tool('shell_exec',command=command,background=True,shell='cmd' if SMOKE['WINDOWS'] else 'bash')
        check(job['status']=='running_in_background','temporary job startup')
        check('JOBS_ACTIVE' in close_error(local,'master'),'active job did not block shutdown')
        local.tool('job_manage',action='stdin',job_id=job['job_id'],input='test\r\n' if SMOKE['WINDOWS'] else 'test\n')
        deadline=time.monotonic()+8
        while time.monotonic()<deadline:
            result=local.tool('job_manage',action='output',job_id=job['job_id'],wait_ms=500)
            if result['status']=='completed':break
        check(result['status']=='completed','test job completion')
        print('OK SSE response before mutation, stale request discarded, active job protection')

        # An unfinished transfer blocks public close; canceling it permits the
        # close, which is initiated through the loopback reverse proxy.
        pending_path = work / 'pending.bin'
        pending = local.tool('fs_transfer', action='upload', path=str(pending_path), size=1,
                             sha256=hashlib.sha256(b'x').hexdigest())
        close_error(public_client, 'public')
        check(settings(admin).get('tunnelMode') == 'custom', 'blocked public close changed settings')
        local.tool('fs_transfer', action='cancel', transfer_id=pending['transfer_id'])
        response_at = time.monotonic()
        check(close_result(public_client, 'public')['may_disconnect'], 'public disconnect warning')
        check(time.monotonic() - response_at < 5, 'proxy close did not respond first')
        time.sleep(0.15)
        check(settings(admin).get('tunnelMode') == 'custom', 'public close applied before delay')
        wait_setting(admin, lambda c: c.get('tunnelMode') == 'none', 'public close did not apply')
        current = settings(admin)
        check(current.get('enabled') is True and current.get('lanBinding') == VIRTUAL_NIC,
              'public close changed master or LAN')
        check(json.loads((data / 'settings.json').read_text(encoding='utf-8'))['tunnelMode'] == 'none',
              'public close was not persisted')
        check_closed(proxy)
        check(local.tool('mcp_close', target='public') == {'status': 'already_closed', 'target': 'public'},
              'public close was not idempotent')
        admin('save_settings', settings={'tunnelMode': 'custom', 'preferredTunnelMode': 'custom',
                                         'customPublicUrl': public, 'proxyPort': proxy},
              autoInstall=False)
        wait_proxy(proxy, key)
        print('OK transfer guard, proxy-origin public close, delayed shutdown and idempotence')

        # The master switch leaves LAN/public configuration intact and the
        # local admin endpoint remains the recovery path.
        close_result(local, 'master')
        time.sleep(0.15)
        check(settings(admin).get('enabled') is True, 'master close applied before delay')
        wait_setting(admin, lambda c: c.get('enabled') is False, 'master close did not apply')
        current = settings(admin)
        check(current.get('lanBinding') == VIRTUAL_NIC and current.get('tunnelMode') == 'custom',
              'master close discarded LAN/public configuration')
        disk = json.loads((data / 'settings.json').read_text(encoding='utf-8'))
        check(disk.get('enabled') is False and disk.get('lanBinding') == VIRTUAL_NIC
              and disk.get('tunnelMode') == 'custom', 'master close was not persisted')
        admin('toggle_enabled', enabled=True)
        wait_setting(admin, lambda c: c.get('enabled') is True, 'master recovery failed')
        wait_proxy(proxy, key)
        check(settings(admin) == original, 'master recovery changed persisted choices')
        print('OK delayed master close, retained bindings, local admin recovery and persistence')
        check(server.poll() is None, 'server exited prematurely')


if __name__ == '__main__':
    if len(sys.argv) != 2 or sys.version_info < (3, 11):
        sys.exit('usage: python3.11+ test/remote-control.py PATH_TO_PC_MCP')
    try:
        binary = Path(sys.argv[1]).resolve(strict=True)
        check(binary.is_file(), 'expected compiled executable')
        with tempfile.TemporaryDirectory(prefix='pc-mcp-remote-') as tmp:
            root = Path(tmp).resolve()
            run(binary, root)
    except Exception as exc:
        frames = [f'{f.name}:{f.lineno}' for f in __import__('traceback').extract_tb(exc.__traceback__)
                  if f.filename == __file__]
        reason = str(exc) if isinstance(exc, Failure) else type(exc).__name__
        sys.exit(f'FAIL {" > ".join(frames)}: {reason}')
