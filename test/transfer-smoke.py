#!/usr/bin/env python3
"""Python 3.11+: python -I -B test/transfer-smoke.py PATH_TO_PC_MCP [--large]

Loopback-only black-box checks for the fs_transfer MCP tool.  The native smoke
helpers are loaded with runpy so this test keeps the same isolated settings,
server startup, HTTP client and MCP session handling without modifying them.
"""

import hashlib
import http.client
import json
import os
import re
import runpy
import secrets
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit


SMOKE = runpy.run_path(str(Path(__file__).with_name('native-smoke.py')))
Failure = SMOKE['Failure']
Client = SMOKE['Client']
HOST = SMOKE['HOST']
ENDPOINT = SMOKE['ENDPOINT']
TIMEOUT = SMOKE['TIMEOUT']
WINDOWS = SMOKE['WINDOWS']
api = SMOKE['api']
bearer = SMOKE['bearer']
check = SMOKE['check']
child = SMOKE['child']
environment = SMOKE['environment']
free_port = SMOKE['free_port']
request = SMOKE['request']
wait_ready = SMOKE['wait_ready']


CHUNK_SIZE = 4 * 1024 * 1024
HEX32 = re.compile(r'^[0-9a-f]{32}$')
HEX64 = re.compile(r'^[0-9a-f]{64}$')


def raw(port, path, method, *, body=b'', headers=None, statuses=(200,), limit=CHUNK_SIZE + 1024):
    """Make one direct loopback HTTP request, with bounded response reads."""
    conn = http.client.HTTPConnection(HOST, port, timeout=TIMEOUT)
    try:
        conn.request(method, path, body=body, headers=dict(headers or {}))
        res = conn.getresponse()
        check(res.status in statuses,
              f'{method}: unexpected HTTP status {res.status}')
        data = res.read(limit + 1)
        check(len(data) <= limit, 'oversized transfer HTTP response')
        return res.status, res.headers, data
    finally:
        conn.close()


def transfer_url(info, port, transfer_id):
    check(isinstance(info, dict), 'transfer response object')
    check(HEX32.fullmatch(info.get('transfer_id', '')) and info['transfer_id'] == transfer_id,
          'transfer id format')
    url = info.get('url')
    parsed = urlsplit(url) if isinstance(url, str) else None
    check(parsed and parsed.scheme in ('http', 'https') and parsed.hostname in (HOST, 'localhost'),
          'transfer URL authority')
    check(parsed.port == port and parsed.path.endswith('/transfer/' + transfer_id),
          'transfer URL path')
    return parsed.path


def transfer_info(info, port, action, size, digest, *, token=True):
    check(info.get('action') == action and info.get('size') == size and info.get('sha256') == digest,
          'transfer metadata')
    check(info.get('chunk_size') == CHUNK_SIZE and isinstance(info.get('offset'), int)
          and 0 <= info['offset'] <= size, 'transfer chunk metadata')
    check(info.get('status') in ('waiting', 'transferring', 'verifying', 'completed',
                                 'cancelled', 'failed'), 'transfer status')
    check(isinstance(info.get('progress'), (int, float)), 'transfer progress')
    if token:
        check(isinstance(info.get('token'), str) and len(info['token']) >= 16, 'transfer token')
    else:
        check('token' not in info, 'token leaked by status/list')


def no_token_listing(client, transfer_id=None):
    listing = client.tool('fs_transfer', action='list')
    check(isinstance(listing.get('transfers'), list), 'transfer list shape')
    for item in listing['transfers']:
        check('token' not in item, 'transfer list exposed token')
    if transfer_id is not None:
        check(any(item.get('transfer_id') == transfer_id for item in listing['transfers']),
              'transfer missing from list')


def tool_error(client, **args):
    client.text('fs_transfer', error=True, **args)


def put_chunk(port, path, token, offset, chunk, *, digest=None):
    headers = {
        **bearer(token),
        'Upload-Offset': str(offset),
        'X-Chunk-SHA256': digest or hashlib.sha256(chunk).hexdigest(),
        'Content-Type': 'application/octet-stream',
        'Content-Length': str(len(chunk)),
    }
    status, _, body = raw(port, path, 'PUT', body=chunk, headers=headers, statuses=tuple(range(200, 600)))
    if status == 200:
        check(json.loads(body).get('offset') == offset + len(chunk), 'upload offset reply')
    return status


def finish(port, path, token, digest, *, expected=(200,)):
    status, _, body = raw(port, path + '/finish', 'POST',
                         body=json.dumps({'sha256': digest}).encode(),
                         headers={**bearer(token), 'Content-Type': 'application/json'},
                         statuses=expected)
    if not body:
        return status, {}
    try:
        return status, json.loads(body)
    except (TypeError, ValueError):
        # Error responses only promise their HTTP status; they need not expose
        # a JSON body.  A successful finish is checked by the caller.
        return status, {}


def head(port, path, token, *, expected=(200,)):
    return raw(port, path, 'HEAD', headers=bearer(token), statuses=expected, limit=64 * 1024)


def expect_range(port, path, token, start, end, total, expected):
    status, headers, body = raw(port, path, 'GET', headers={**bearer(token),
                                                               'Range': f'bytes={start}-{end}'},
                                statuses=(206,), limit=CHUNK_SIZE)
    check(status == 206 and len(body) == end - start + 1, 'download range length')
    check(headers.get('Content-Range') == f'bytes {start}-{end}/{total}', 'download content range')
    check(headers.get('Content-Length') == str(len(body)), 'download content length')
    check(headers.get('X-Chunk-SHA256') == hashlib.sha256(body).hexdigest(), 'download chunk hash')
    check(body == expected[start:end + 1], 'download bytes')


def data_for(size):
    # A deterministic prefix plus OS randomness exercises binary bytes without
    # putting any payload in diagnostics.  The prefix also prevents all-zero
    # data from accidentally hiding a transfer bug.
    seed = hashlib.sha256(b'pc-mcp-transfer-smoke').digest()
    body = bytearray((seed[i % len(seed)] ^ (i * 29 & 0xff)) for i in range(min(size, 8192)))
    while len(body) < size:
        body.extend(os.urandom(min(1024 * 1024, size - len(body))))
    return bytes(body)


def complete_small_upload(client, port, path, payload, *, expected_sha256='missing'):
    digest = hashlib.sha256(payload).hexdigest()
    info = client.tool('fs_transfer', action='upload', path=str(path), size=len(payload),
                       sha256=digest, expected_sha256=expected_sha256)
    tid = info['transfer_id']
    transfer_info(info, port, 'upload', len(payload), digest)
    transfer_path = transfer_url(info, port, tid)
    token = info['token']
    if payload:
        check(put_chunk(port, transfer_path, token, 0, payload) == 200, 'small upload chunk')
    status, result = finish(port, transfer_path, token, digest)
    check(status == 200 and result.get('status') == 'completed'
          and result.get('sha256_verified') is True, 'small upload finish')
    return tid


def upload_cases(a, b, port, work, large):
    size = (65 * 1024 * 1024 + 17) if large else (2 * CHUNK_SIZE + 321)
    payload = data_for(size)
    digest = hashlib.sha256(payload).hexdigest()
    target = work / '远端-随机二进制.bin'
    info = a.tool('fs_transfer', action='upload', path=str(target), size=size, sha256=digest)
    tid = info['transfer_id']
    transfer_info(info, port, 'upload', size, digest)
    path = transfer_url(info, port, tid)
    old_token = info['token']
    no_token_listing(a, tid)
    no_token_listing(b)

    status, headers, _ = head(port, path, old_token)
    check(status == 200 and headers.get('Upload-Offset') == '0'
          and headers.get('X-File-Size') == str(size), 'upload HEAD metadata')
    _, _, _ = head(port, path, 'wrong-transfer-token', expected=(401, 404))
    check(put_chunk(port, path, old_token, 1, payload[:CHUNK_SIZE]) in range(400, 500),
          'cross-offset upload rejected')
    check(put_chunk(port, path, old_token, 0, payload[:CHUNK_SIZE], digest='0' * 64) in range(400, 500),
          'bad chunk hash rejected')
    check(put_chunk(port, path, old_token, 0, payload[:CHUNK_SIZE]) == 200, 'first upload chunk')
    # Replaying the same last confirmed chunk is explicitly idempotent.
    check(put_chunk(port, path, old_token, 0, payload[:CHUNK_SIZE]) == 200, 'upload replay idempotence')

    current = a.tool('fs_transfer', action='status', transfer_id=tid)
    transfer_info(current, port, 'upload', size, digest, token=False)
    check(current['offset'] == CHUNK_SIZE, 'upload status offset')
    tool_error(b, action='status', transfer_id=tid)

    resumed = a.tool('fs_transfer', action='resume', transfer_id=tid)
    transfer_info(resumed, port, 'upload', size, digest)
    check(resumed['token'] != old_token and resumed['offset'] == CHUNK_SIZE, 'resume token rotation')
    check(head(port, path, old_token, expected=(401, 404))[0] in (401, 404),
          'old upload token invalidated')
    token = resumed['token']
    offset = CHUNK_SIZE
    while offset < size:
        chunk = payload[offset:min(offset + CHUNK_SIZE, size)]
        check(put_chunk(port, path, token, offset, chunk) == 200, 'upload chunk')
        offset += len(chunk)
    status, result = finish(port, path, token, digest)
    check(status == 200 and result.get('status') == 'completed'
          and result.get('sha256_verified') is True, 'upload finish')
    check(target.read_bytes() == payload, 'uploaded file bytes')
    done = a.tool('fs_transfer', action='status', transfer_id=tid)
    transfer_info(done, port, 'upload', size, digest, token=False)
    check(done['status'] == 'completed' and done['offset'] == size, 'completed upload status')

    bad_final_payload = b'bad-final-hash-check'
    bad_final_digest = hashlib.sha256(bad_final_payload).hexdigest()
    bad_final = a.tool('fs_transfer', action='upload', path=str(work / 'bad-final.bin'),
                       size=len(bad_final_payload), sha256=bad_final_digest)
    bad_final_path = transfer_url(bad_final, port, bad_final['transfer_id'])
    check(put_chunk(port, bad_final_path, bad_final['token'], 0, bad_final_payload) == 200,
          'bad final hash setup')
    status, result = finish(port, bad_final_path, bad_final['token'], '0' * 64,
                            expected=tuple(range(400, 500)))
    check(status in range(400, 500) and result.get('error') == 'HASH_MISMATCH',
          'bad final upload hash rejected')
    a.tool('fs_transfer',action='cancel',transfer_id=bad_final['transfer_id'])
    # The finish request may agree with the declared digest while actual
    # on-disk bytes do not. Verify the server does not trust that assertion.
    corrupt=work/'corrupt.bin'
    bad=a.tool('fs_transfer',action='upload',path=str(corrupt),size=1,sha256='0'*64)
    route=urlsplit(bad['url']).path
    check(put_chunk(port,route,bad['token'],0,b'x')==200,'valid per-block hash')
    _,failure=finish(port,route,bad['token'],'0'*64,expected=(422,))
    check(failure['error']=='HASH_MISMATCH' and not corrupt.exists(),'failed upload must never be published')
    head(port,route,bad['token'],expected=(404,))
    check(a.tool('fs_transfer',action='status',transfer_id=bad['transfer_id'])['status']=='failed','failed task status')

    # An existing path is protected unless its original SHA is explicitly
    # supplied.  The stale SHA must also be rejected.
    existing = work / '已有-目标.bin'
    original = b'original destination bytes\x00\xff'
    existing.write_bytes(original)
    original_sha = hashlib.sha256(original).hexdigest()
    replacement = b'replacement\x00\x01'
    replacement_sha = hashlib.sha256(replacement).hexdigest()
    tool_error(a, action='upload', path=str(existing), size=len(replacement), sha256=replacement_sha)
    tool_error(a, action='upload', path=str(existing), size=len(replacement), sha256=replacement_sha,
               expected_sha256='0' * 64)
    complete_small_upload(a, port, existing, replacement, expected_sha256=original_sha)
    check(existing.read_bytes() == replacement, 'expected SHA replacement')

    empty = work / '空文件.bin'
    empty_digest = hashlib.sha256(b'').hexdigest()
    empty_info = a.tool('fs_transfer', action='upload', path=str(empty), size=0, sha256=empty_digest)
    empty_path = transfer_url(empty_info, port, empty_info['transfer_id'])
    status, result = finish(port, empty_path, empty_info['token'], empty_digest)
    check(status == 200 and result.get('status') == 'completed'
          and result.get('sha256_verified') is True and empty.exists() and empty.read_bytes() == b'',
          'empty upload')

    download_cases(a, b, port, target, payload, digest, path, old_token)


def download_cases(a, b, port, source, payload, digest, upload_path, upload_token):
    info = a.tool('fs_transfer', action='download', path=str(source))
    tid = info['transfer_id']
    size = len(payload)
    transfer_info(info, port, 'download', size, digest)
    path = transfer_url(info, port, tid)
    token = info['token']
    no_token_listing(a, tid)
    no_token_listing(b)
    check(head(port, path, upload_token, expected=(401, 404))[0] in (401, 404),
          'upload token cannot download')
    status, headers, _ = head(port, path, token)
    check(status == 200 and headers.get('Upload-Offset') == '0'
          and headers.get('X-File-Size') == str(size), 'download HEAD metadata')
    check(raw(port, path, 'GET', headers={**bearer(token), 'Range': f'bytes=0-{CHUNK_SIZE}'},
              statuses=tuple(range(400, 500)), limit=CHUNK_SIZE)[0] in range(400, 500),
          'oversized download range rejected')
    first_end = min(CHUNK_SIZE, size) - 1
    expect_range(port, path, token, 0, first_end, size, payload)
    # Earlier ranges remain readable after the first read.
    expect_range(port, path, token, 0, first_end, size, payload)
    offset = first_end + 1
    while offset < size:
        end = min(offset + CHUNK_SIZE, size) - 1
        expect_range(port, path, token, offset, end, size, payload)
        offset = end + 1
    current = a.tool('fs_transfer', action='status', transfer_id=tid)
    transfer_info(current, port, 'download', size, digest, token=False)
    check(current['offset'] == size, 'download status offset')
    status, result = finish(port, path, token, digest)
    check(status == 200 and result.get('status') == 'completed'
          and result.get('sha256_verified') is True, 'download finish')

    cancelled = a.tool('fs_transfer', action='upload', path=str(source) + '.cancelled', size=1,
                       sha256=hashlib.sha256(b'x').hexdigest())
    cancelled_path = transfer_url(cancelled, port, cancelled['transfer_id'])
    cancelled_result = a.tool('fs_transfer', action='cancel', transfer_id=cancelled['transfer_id'])
    check(isinstance(cancelled_result, dict) and 'token' not in cancelled_result, 'cancel result')
    check(head(port, cancelled_path, cancelled['token'], expected=(401, 404))[0] in (401, 404),
          'cancel invalidates HTTP token')
    tool_error(a, action='resume', transfer_id=cancelled['transfer_id'])


def run(binary, root, large):
    data, work = root / 'data', root / 'work'
    data.mkdir()
    work.mkdir()
    env = environment(root, data)
    key = 'PC-' + secrets.token_hex(16).upper()
    name = 'transfer-' + secrets.token_hex(8)
    port = free_port()
    settings = dict(enabled=True, instanceName=name, accessKey=key, endpointPath=ENDPOINT,
                    bindHost=HOST, port=port, proxyPort=free_port(port), allowQueryKey=True,
                    lanBinding=None, tunnelMode='none', preferredTunnelMode='custom',
                    autoStart=False, externalMcps=[])
    (data / 'settings.json').write_text(json.dumps(settings), encoding='utf-8')
    with child(binary, '--serve', root, env) as server:
        wait_ready(server, port, name)
        a = Client(port, key, name, 'transfer-a')
        b = Client(port, key, name, 'transfer-b')
        tools = a.rpc('tools/list')['tools']
        check(any(tool.get('name') == 'fs_transfer' for tool in tools), 'fs_transfer tool missing')
        tool_error(a, action='upload', path=str(work / 'missing-sha'), size=0)
        tool_error(a, action='upload', path=str(work / 'bad-sha'), size=0, sha256='bad')
        upload_cases(a, b, port, work, large)
        end_to_end(a,b,port,work)
        boundaries(a,b,port,settings['proxyPort'],key,name,work)
        check(server.poll() is None, 'server exited prematurely')


def end_to_end(a,b,port,work):
    script=Path(__file__).resolve().parents[1]/'scripts'/'transfer.py'
    origin=f'http://{HOST}:{port}'
    def client(mode,path,task=None,*,fail=False,origin_url=origin):
        cmd=[sys.executable,'-I','-B',str(script),mode,str(path)]
        if task is not None:cmd+=['--origin',origin_url]
        res=subprocess.run(cmd,input=json.dumps(task).encode()+b'\n',capture_output=True,timeout=40)
        if task:
            check(task['token'].encode() not in res.stdout+res.stderr,'local client leaked token')
        check(res.returncode==(2 if fail else 0),f'{mode} local client returned {res.returncode}')
        if not fail:return json.loads(res.stdout)
    for length in (0,2*CHUNK_SIZE+123):
        src=work/f'工作区 {length}.bin';dst=work/f'接收目录/远端 {length}.bin';copy=work/f'回传 {length}.bin'
        src.write_bytes(data_for(length))
        spec=client('inspect',src)
        up=a.tool('fs_transfer',path=str(dst),**spec)
        check(not dst.exists(),'final file visible before upload')
        client('upload',src,up,fail=True,origin_url=f'http://{HOST}:{port+1}')
        if length:
            check(put_chunk(port,urlsplit(up['url']).path,up['token'],0,src.read_bytes()[:4567])==200,'initial short chunk')
            up=a.tool('fs_transfer',action='resume',transfer_id=up['transfer_id'])
        check(client('upload',src,up)['status']=='completed','upload client')
        check(src.read_bytes()==dst.read_bytes(),'upload bytes mismatch')
        down=b.tool('fs_transfer',action='download',path=str(dst))
        if length:
            expect_range(port,urlsplit(down['url']).path,down['token'],0,999,length,src.read_bytes())
            part=work/f".pc-mcp-{down['transfer_id']}.part";part.write_bytes(src.read_bytes()[:600])
            down=b.tool('fs_transfer',action='resume',transfer_id=down['transfer_id'])
        check(client('download',copy,down)['status']=='completed','download client')
        check(src.read_bytes()==copy.read_bytes(),'round trip bytes mismatch')
        client('download',copy,down,fail=True)
        head(port,urlsplit(down['url']).path,down['token'],expected=(404,))
    print('OK real workspace client: empty and multi-chunk both ways, resume from short prefix, wrong origin and no overwrite')
    if WINDOWS:
        for shell in ('powershell.exe','pwsh.exe'):
            import shutil
            if not shutil.which(shell):continue
            psenv=dict(os.environ)
            if shell=='powershell.exe':psenv={k:v for k,v in psenv.items() if k.lower()!='psmodulepath'}
            policy=subprocess.run([shell,'-NoProfile','-NonInteractive','-Command','Get-ExecutionPolicy'],env=psenv,capture_output=True,timeout=10)
            if policy.returncode or policy.stdout.strip() in (b'Restricted',b'AllSigned'):
                print('SKIP script execution under existing system policy:',shell);continue
            def powershell(mode,path,task=None):
                args=[shell,'-NoLogo','-NoProfile','-NonInteractive','-File',str(script.with_suffix('.ps1')),mode,str(path)]
                if task:args+=['-Origin',origin]
                r=subprocess.run(args,input=json.dumps(task).encode()+b'\n',capture_output=True,env=psenv,timeout=35)
                check(r.returncode==0,f'{shell} {mode} exit {r.returncode}')
                if task:check(task['token'].encode() not in r.stdout+r.stderr,'PowerShell output leaked token')
                return json.loads(r.stdout.decode('utf-8-sig'))
            src=work/'local PS.bin';dst=work/(shell+'-server.bin');copy=work/(shell+'-download.bin')
            src.write_bytes(data_for(CHUNK_SIZE+311))
            up=a.tool('fs_transfer',path=str(dst),**powershell('inspect',src))
            check(powershell('upload',src,up)['status']=='completed','PowerShell upload')
            down=b.tool('fs_transfer',action='download',path=str(dst))
            check(powershell('download',copy,down)['status']=='completed','PowerShell download')
            check(src.read_bytes()==copy.read_bytes()==dst.read_bytes(),'PowerShell roundtrip bytes')
            print('OK local client without Python:',shell)


def boundaries(a,b,port,proxy,key,name,work):
    def prepare(client,label):
        return client.tool('fs_transfer',action='upload',path=str(work/label),size=1,sha256=hashlib.sha256(b'x').hexdigest())
    task=prepare(b,'session-removed');path=urlsplit(task['url']).path
    raw(port,path,'GET',headers={**bearer(task['token']),'Range':'bytes=0-0'},statuses=(405,))
    # Predictable rejection from the headers alone. Do not race a client
    # sending 4 MiB against an HTTP/1.1 server closing the refused request.
    raw(port,path,'PUT',headers={**bearer(task['token']),'Content-Type':'application/octet-stream',
        'Upload-Offset':'0','X-Chunk-SHA256':'0'*64,'Content-Length':str(CHUNK_SIZE+1),
        'Expect':'100-continue'},statuses=(413,))
    head(port,path,key,expected=(404,))
    raw(port,path+'?key=test','HEAD',headers=bearer(task['token']),statuses=(404,))
    raw(port,path,'HEAD',headers={**bearer(task['token']),'Origin':'https://invalid.test'},statuses=(403,404))
    check(not any(t['transfer_id']==task['transfer_id'] for t in a.tool('fs_transfer',action='list')['transfers']),'foreign transfer visible')
    tool_error(a,action='cancel',transfer_id=task['transfer_id']);tool_error(a,action='resume',transfer_id=task['transfer_id'])
    headers,_=request(port,'/__admin/login',{'access_key':key},form=True,status=302)
    auth={'Cookie':headers['Set-Cookie'].partition(';')[0],'X-PC-MCP-Admin':'1'}
    def admin(action,**args):return api(port,SMOKE['ADMIN'],dict(action=action,**args),headers=auth)
    check(task['token'] not in json.dumps(admin('status')['auditLog']),'ticket in audit')
    b.close();head(port,path,task['token'],expected=(404,))
    anonymous=SMOKE['message']('tools/call',name='fs_transfer',arguments={'action':'list'})
    check(api(port,ENDPOINT,anonymous,headers=bearer(key))['result']['isError'],'no HTTP session')
    with SMOKE['exchange'](port,ENDPOINT,headers={**bearer(key),'Accept':'text/event-stream'}) as stream:
        channel=SMOKE['event'](stream,'endpoint')
        req=SMOKE['message']('tools/call',name='fs_transfer',arguments=dict(action='download',path=str(work/'回传 0.bin')))
        request(port,channel,req,headers=bearer(key),status=202)
        reply=SMOKE['result'](req,json.loads(SMOKE['event'](stream,'message')))
        check(not reply['isError'],'SSE transfer control')
        sse=json.loads(reply['content'][0]['text']);finish(port,urlsplit(sse['url']).path,sse['token'],sse['sha256'])
    admin('save_settings',settings={'tunnelMode':'custom','customPublicUrl':f'http://{HOST}:{proxy}/office','proxyPort':proxy},autoInstall=False)
    proxied=Client(proxy,key,name,'proxy-xfer')
    issue=prepare(proxied,'scoped');url=urlsplit(issue['url']);tok=issue['token'];prefix='/office'
    check(url.port==proxy and url.path.startswith(prefix+'/transfer/'),'proxy prefix')
    stripped=url.path[len(prefix):]
    head(port,stripped,tok,expected=(404,));head(proxy,stripped,tok)
    check(put_chunk(proxy,stripped,tok,0,b'x')==200,'proxy byte transfer')
    finish(proxy,stripped,tok,issue['sha256']);proxied.close()
    pending=prepare(a,'paused');route=urlsplit(pending['url']).path
    a.close();head(port,route,pending['token'],expected=(404,))
    c=Client(port,key,name,'pause-test');pending=prepare(c,'revoke-me');route=urlsplit(pending['url']).path
    admin('toggle_enabled',enabled=False);head(port,route,pending['token'],expected=(503,))
    admin('toggle_enabled',enabled=True);head(port,route,pending['token'],expected=(404,))
    print('OK session deletion, private audit, SSE, proxy prefix/isolation and pause revocation')


if __name__ == '__main__':
    if len(sys.argv) not in (2, 3) or sys.version_info < (3, 11) or (len(sys.argv) == 3 and sys.argv[2] != '--large'):
        sys.exit('usage: python3.11+ test/transfer-smoke.py PATH_TO_PC_MCP [--large]')
    try:
        binary = Path(sys.argv[1]).resolve(strict=True)
        check(binary.is_file(), 'expected compiled executable')
        with tempfile.TemporaryDirectory(prefix='pc-mcp-transfer-') as tmp:
            run(binary, Path(tmp).resolve(), len(sys.argv) == 3)
        print('OK fs_transfer upload/download, resume, cancellation, isolation, hashes and conflict guards')
    except Exception as exc:
        # Never expose arbitrary HTTP, tokens, credentials, paths or payloads.
        frames = [f'{f.name}:{f.lineno}' for f in __import__('traceback').extract_tb(exc.__traceback__)
                  if f.filename == __file__]
        reason = str(exc) if isinstance(exc, Failure) else type(exc).__name__
        sys.exit(f'FAIL {" > ".join(frames)}: {reason}')
