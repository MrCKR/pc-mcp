"""Windows regression/benchmark. Only read a private off-screen 96x64 window.
Usage: python -I -B test/desktop-engine.py CANDIDATE FIXTURE [BASELINE] [--idle] [--stall]
No system mouse/keyboard, clipboard, monitor pixels or installed profile needed.
"""
import base64
import ctypes as c
import io
import json
import os
import statistics
import struct
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from PIL import Image

idle = '--idle' in sys.argv
stall = '--stall' in sys.argv
paths = [Path(a).resolve(strict=True) for a in sys.argv[1:] if a not in ('--idle','--stall')]
candidate, fixture = paths[:2]
k = c.WinDLL('kernel32', use_last_error=True)
handle, u32 = c.c_void_p, c.c_uint32
k.CreateJobObjectW.argtypes = [handle, c.c_wchar_p]
k.CreateJobObjectW.restype = handle
k.AssignProcessToJobObject.argtypes = [handle, handle]
k.QueryInformationJobObject.argtypes = [handle, u32, handle, u32, handle]
k.CloseHandle.argtypes = [handle]
k.WaitForSingleObject.argtypes = [handle, u32]
k.OpenProcess.argtypes = [u32, c.c_int, u32]
k.OpenProcess.restype = handle
k.QueryFullProcessImageNameW.argtypes = [handle, u32, c.c_wchar_p, c.POINTER(u32)]
k.IsProcessInJob.argtypes = [handle, handle, c.POINTER(c.c_int)]
k.TerminateProcess.argtypes = [handle, u32]


def wincheck(ok):
    if not ok:
        raise c.WinError(c.get_last_error())


class PrivateJob:
    """Count even short-lived children with a private job, never by name."""
    def __init__(self, proc):
        self.parent = proc.pid
        self.job = k.CreateJobObjectW(None, None)
        wincheck(self.job)
        wincheck(k.AssignProcessToJobObject(self.job, int(proc._handle)))

    def counts(self):
        buf = c.create_string_buffer(48)
        wincheck(k.QueryInformationJobObject(self.job, 1, buf, len(buf), None))
        total, active = struct.unpack_from('<II', buf.raw, 36)
        return total - 1, active - 1

    def only_worker(self):
        # Obtain a stable handle to the sole same-executable child of this
        # temporary --stdio process, not to any of the user's applications.
        buf = c.create_string_buffer(128)
        wincheck(k.QueryInformationJobObject(self.job, 3, buf, len(buf), None))
        assert struct.unpack_from('<II', buf.raw) == (2, 2)
        ids = {c.c_size_t.from_buffer(buf, 8+i*c.sizeof(c.c_size_t)).value for i in range(2)}
        ids.remove(self.parent)
        child = k.OpenProcess(0x100000 | 0x1000 | 1, False, ids.pop())
        wincheck(child)
        member = c.c_int()
        wincheck(k.IsProcessInJob(child, self.job, c.byref(member)))
        path, n = c.create_unicode_buffer(32768), u32(32768)
        wincheck(k.QueryFullProcessImageNameW(child, 0, path, c.byref(n)))
        assert member.value and Path(path.value).samefile(candidate)
        return child


@contextmanager
def child(cmd, root, env):
    proc = subprocess.Popen(cmd, cwd=root, env=env, creationflags=subprocess.CREATE_NO_WINDOW,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    try:
        yield proc
    finally:
        proc.stdin.close()
        try:
            proc.wait(timeout=6)
        except subprocess.TimeoutExpired:
            proc.kill(); proc.wait(); raise
        proc.stdout.close()


def rpc(proc, name, params, error=False):
    payload = dict(jsonrpc='2.0', id=1, method='tools/call', params=dict(name=name, arguments=params))
    proc.stdin.write(json.dumps(payload).encode()+b'\n'); proc.stdin.flush()
    result = json.loads(proc.stdout.readline())['result']
    assert result['isError'] == error, result['content'][0]['text'][:200]
    if error:
        return result['content'][0]['text']
    return result['content']


def worker_protocol(root,env):
    # Arbitrary fragmentation and concatenation are valid. Neither driver
    # management nor arbitrary command-line forwarding is part of this IPC.
    def packet(args):
        raw=json.dumps(dict(args=args,body=None)).encode()
        return struct.pack('<I',len(raw))+raw
    with child([candidate,'--desktop-worker'], root, env) as p:
        ping=packet(['--display-helper','--capture-status'])
        p.stdin.write(ping[:2]);p.stdin.flush()
        p.stdin.write(ping[2:]+ping+packet(['--display-helper','--verify-driver']));p.stdin.flush()
        for expected in (0,0,64):
            code,n=struct.unpack('<iI',p.stdout.read(8))
            assert code==expected and 0<n<4096
            raw=p.stdout.read(n)
            if code==0:assert 'session' in json.loads(raw)
            else:assert raw==b'INVALID_DESKTOP_REQUEST'
        assert p.wait(timeout=5)==64
    with child([candidate,'--desktop-worker'], root, env) as p:
        p.stdin.write(struct.pack('<I',0xffffffff));p.stdin.flush()
        assert p.wait(timeout=5)==65 and p.stdout.read()==b''
    print('OK partial and consecutive IPC messages, command filter, length limit')


def hung_window(root,env):
    with child([fixture,'--stall'],root,env) as window,child([candidate,'--stdio'],root,env) as server:
        hwnd=int(window.stdout.readline());job=PrivateJob(server)
        try:
            start=time.monotonic()
            try:
                reply=rpc(server,'screen_capture',dict(hwnd=hwnd))
                check=json.loads(reply[0]['text'])
                assert check['backend']=='wgc' and any('timeout' in a for a in check['attempts']), (check['backend'],check['attempts'])
            except AssertionError as exc:
                # Some machines cannot use WGC on off-screen windows.
                assert 'CAPTURE_UNAVAILABLE' in str(exc) and 'timeout' in str(exc),exc
            elapsed=time.monotonic()-start
            assert 4.7<elapsed<13 and job.counts()[0]>=2,elapsed
            # A fresh target must still be readable, with no bytes from the
            # stalled request on the newly opened channel.
            with child([fixture],root,env) as fresh:
                hwnd2=int(fresh.stdout.readline())
                answer=rpc(server,'screen_capture',dict(hwnd=hwnd2))
                assert json.loads(answer[0]['text'])['backend']=='printwindow'
            print(f'OK hung PrintWindow isolated; next capture worked ({elapsed:.2f}s including fallback)')
        finally:
            k.CloseHandle(job.job)


def benchmark(exe, root, env):
    with child([fixture], root, env) as window, child([exe,'--stdio'], root, env) as server:
        hwnd = int(window.stdout.readline())
        job = PrivateJob(server)
        try:
            def shot(**options):
                assert window.poll() is None
                return rpc(server, 'screen_capture', dict(hwnd=hwnd, **options))
            def tree():
                assert window.poll() is None
                return rpc(server,'gui_action',dict(action='ui_tree',hwnd=hwnd))
            for name,op in [('window_png',shot), ('ui_tree',tree)]:
                times=[]
                start_count=job.counts()[0]
                for _ in range(13):
                    start=time.perf_counter_ns(); result=op(); times.append((time.perf_counter_ns()-start)/1e6)
                    meta=json.loads(result[0]['text'])
                    if op==shot:
                        assert meta['backend']=='printwindow' and result[1]['mimeType']=='image/png'
                        with Image.open(io.BytesIO(base64.b64decode(result[1]['data']))) as im:
                            assert im.size==(96,64) and im.convert('RGB').getpixel((24,32))==(0,0,255)
                    else:
                        assert meta['backend']=='uia' and meta['hwnd']==hwnd
                total,active=job.counts()
                print(json.dumps(dict(version=exe.name,op=name,requests=len(times),first_ms=round(times[0],2),
                    warm_median_ms=round(statistics.median(times[1:]),2),started_children=total-start_count,live_children=active)),flush=True)
                if exe==candidate:
                    assert (total,active)==(1,1),(total,active)
            if exe!=candidate:
                return
            saved=root/'sample.jpg'
            result=shot(format='jpeg',quality=87,max_width=48,save_path=str(saved))
            m=json.loads(result[0]['text']); img=base64.b64decode(result[1]['data'],validate=True)
            assert result[1]['mimeType']=='image/jpeg' and saved.read_bytes()==img and len(img)==m['encoded_bytes']
            assert m['format']=='jpeg' and m['quality']==87 and m['frame_input'] and m['scale_x']==0.5
            assert len(m['frame_id'])==32 and m['frame_ttl_seconds']==30
            with Image.open(io.BytesIO(img)) as im:
                assert im.format=='JPEG' and im.size==(48,32)
                assert im.convert('RGB').getpixel((12,16))[2]>220 and im.convert('RGB').getpixel((36,16))[1]>220
            # Out-of-range coordinates are rejected in Rust, before desktop dispatch.
            def reject(token):
                return rpc(server,'gui_action',dict(action='click',frame_id=token,x=2**40,y=2**40),True)
            assert 'FRAME_BOUNDS' in reject(m['frame_id'])
            assert 'FRAME_STALE' in reject(m['frame_id'])
            previous=json.loads(shot()[0]['text'])['frame_id']
            newer=json.loads(shot(format='jpeg')[0]['text'])
            assert newer['quality']==85 and 'FRAME_STALE' in reject(previous)
            for options in [dict(quality=15),dict(format='jpeg',quality=0),dict(format='webp')]:
                rpc(server,'screen_capture',dict(hwnd=hwnd,**options),True)
            assert 'FRAME_STALE' in reject(newer['frame_id'])
            assert job.counts()==(1,1)
            owned=job.only_worker()
            try:
                wincheck(k.TerminateProcess(owned, 78));assert k.WaitForSingleObject(owned,5000)==0
            finally:
                k.CloseHandle(owned)
            assert json.loads(shot()[0]['text'])['backend']=='printwindow'
            assert job.counts()==(2,1)
            print('OK JPEG size/bytes/quality, frame bounds, invalidation, worker loss and restart',flush=True)
            if idle:
                owned=job.only_worker()
                try:
                    t=time.monotonic();assert k.WaitForSingleObject(owned,37000)==0
                    elapsed=time.monotonic()-t
                    assert 27<elapsed<37 and job.counts()==(2,0)
                    print(f'OK idle worker exited after {elapsed:.2f}s',flush=True)
                finally:
                    k.CloseHandle(owned)
                # The first test window self-closes at 30s. Only capture the new fixture.
                with child([fixture],root,env) as second:
                    hwnd2=int(second.stdout.readline())
                    rpc(server,'screen_capture',dict(hwnd=hwnd2))
                    assert job.counts()==(3,1)
            owned=job.only_worker()
            try:
                server.stdin.close();assert server.wait(timeout=6)==0 and k.WaitForSingleObject(owned,3000)==0
            finally:
                k.CloseHandle(owned)
            print('OK parent EOF closes desktop worker',flush=True)
        finally:
            k.CloseHandle(job.job)


with tempfile.TemporaryDirectory(prefix='pcmcp-engine-') as td:
    root=Path(td)
    for exe in paths[2:]+[candidate]:
        env=dict(os.environ,PC_MCP_DATA_DIR=str(root/exe.stem),TMP=td,TEMP=td)
        benchmark(exe,root,env)
    worker_protocol(root,env)
    if stall: hung_window(root,env)
