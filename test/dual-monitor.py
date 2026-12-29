"""Explicit, opt-in dual-screen QA. Never requests a user's window/desktop pixels.
Only JSON summaries leave this process; no input, desktop image files or driver changes.
"""
import base64
import io
import json
import os
from pathlib import Path
import subprocess as sp
import sys
import tempfile
import time
from PIL import Image

exe,fixture=(Path(arg).resolve(strict=True) for arg in sys.argv[1:3])
if sys.argv[3:] not in (['--markers'],['--markers','--compare']):raise SystemExit('Explicit --markers required')
colors=[(35,111,236),(43,211,184),(245,132,54),(190,77,208)]
with tempfile.TemporaryDirectory(prefix='pcmcp-dual-') as root:
    env=dict(os.environ,PC_MCP_DATA_DIR=root,TEMP=root,TMP=root)
    opts=dict(env=env,cwd=root,creationflags=sp.CREATE_NO_WINDOW,stdout=sp.PIPE,stderr=sp.DEVNULL)
    def target(args):
        body=json.dumps({'name':'capture_target','arguments':args}).encode()
        return json.loads(sp.run([exe,'--automation'],**opts,input=body,timeout=5,check=True).stdout)
    status=json.loads(sp.run([exe,'--display-helper','--capture-status'],**opts,timeout=5,check=True).stdout)
    assert status['known'] and status['unlocked'] and status['active'] and not status['remote'] and status['localOutputs']==2
    whole=target({})
    screens=[target({'display_index':i}) for i in (0,1)]
    for name,row in zip(['default','index 0','index 1'],[whole,*screens]):
        print(name, {k:row[k] for k in ('x','y','width','height','route','screens')})
    left,right=sorted(screens,key=lambda d:d['x'])
    expected_layout=[dict(index=i,x=s['x'],y=s['y'],width=s['width'],height=s['height'],primary=(s['x']==0 and s['y']==0)) for i,s in enumerate(screens)]
    if 'displays' in whole:
        assert whole['displays']==expected_layout and all(s['displays']==expected_layout for s in screens)
        print('Matched display list:',whole['displays'])
    assert whole['x']==left['x'] and left['x']+left['width']==right['x']
    assert whole['width']==left['width']+right['width'] and left['height']==whole['height']==right['height']
    assert 'out of range' in target({'display_index':2})['error']
    assert 'REGION_OUTSIDE_DESKTOP' in target({'region':{'x':left['x']-100,'y':left['y'],'width':32,'height':32}})['error']
    with sp.Popen([exe,'--stdio'],**opts,stdin=sp.PIPE) as server,sp.Popen([fixture,'--markers'],**opts,stdin=sp.PIPE) as mark:
        try:
            info=mark.stdout.readline().split()
            if not info:raise RuntimeError('Marker unavailable, exit '+str(mark.wait(timeout=2)))
            seam,y,w,h=map(int,info)
            assert (seam,w,h)==(right['x'],whole['width'],whole['height'])
            print('Synthetic full canvas verified:',w*h,'pixels')
            def visible():
                mark.stdin.write(b'?');mark.stdin.flush()
                if mark.stdout.readline().strip()!=b'visible':raise RuntimeError('Marker no longer unobstructed')
            def take(offset,count,fmt='png',factor=1,method=None):
                x=seam-96+48*offset;width=48*count
                args={'region':dict(x=x,y=y,width=width,height=64),'max_width':width//factor,'format':fmt}
                visible()
                t=time.perf_counter()
                if method:
                    sel=target(args);assert sel['route']=='desktop'
                    visible()
                    r=sp.run([exe,'--capture',method,str(x),str(y),str(width),'64','0','0','desktop',sel['identity']],
                             **{**opts,'stderr':sp.PIPE},timeout=6)
                    visible()
                    if r.returncode:
                        print(method,'unavailable',r.returncode,r.stderr[:98]);return False
                    header,data=r.stdout.split(b'\n',1)
                    assert list(map(int,header.split()))[:6]==[x,y,width,64,width,64]
                    meta=dict(backend=method,attempts=[],uniform=bool(int(header.split()[6])))
                else:
                    req=dict(jsonrpc='2.0',id=1,method='tools/call',params=dict(name='screen_capture',arguments=args))
                    server.stdin.write(json.dumps(req).encode()+b'\n');server.stdin.flush()
                    result=json.loads(server.stdout.readline())['result']
                    visible()
                    if result['isError']:raise RuntimeError(result['content'][0]['text'][:160])
                    msg,image=result['content'];meta=json.loads(msg['text'])
                    assert meta['route']=='desktop' and meta['screens']==2
                    if 'displays' in whole:assert meta['displays']==expected_layout
                    assert (meta['origin_x'],meta['origin_y'],meta['capture_width'],meta['capture_height'])==(x,y,width,64)
                    assert meta['scale_x']==meta['scale_y']==1/factor and image['mimeType']=='image/'+fmt
                    data=base64.b64decode(image['data'],validate=True)
                ms=round(1000*(time.perf_counter()-t),2)
                with Image.open(io.BytesIO(data)) as raw:
                    rgb=raw.convert('RGB');assert rgb.size==(width//factor,64//factor)
                    bad=0;total=0
                    for px in range(rgb.width):
                        if (factor>1 or fmt=='jpeg') and min(px%(48//factor),48//factor-1-px%(48//factor))<3:continue
                        expected=colors[offset+px*factor//48]
                        for py in range(2,rgb.height-2):
                            total+=1
                            bad+=max(abs(a-b) for a,b in zip(rgb.getpixel((px,py)),expected))>(12 if fmt=='jpeg' else 2)
                print(json.dumps(dict(x=x,y=y,source=f'{width}x64',encoded=f'{rgb.width}x{rgb.height}',format=fmt,
                     backend=meta['backend'],attempts=meta['attempts'],uniform=meta['uniform'],checked=total,bad=bad,ms=ms)),flush=True)
                return bad==0 and (method is not None or (meta['frame_input'] and len(meta['frame_id'])==32))
            if '--compare' in sys.argv:
                for method in ['gdi','dxgi','wgc']:
                    for offset,count in [(0,2),(2,2),(0,4)]:take(offset,count,method=method)
            checks=[take(0,2),take(2,2),take(0,4),take(0,4,'png',2),take(0,4,'jpeg',2)]
            assert all(checks),checks
        finally:
            mark.stdin.close();server.stdin.close();mark.wait(timeout=3);server.wait(timeout=7)
        assert mark.returncode==server.returncode==0
    print('OK: index and desktop geometry, live scoped marker pixels, clipping, seam, scale, PNG/JPEG; no input')
