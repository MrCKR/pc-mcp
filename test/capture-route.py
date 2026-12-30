"""Windows QA: select a monitor without reading pixels, then request only our
own off-screen test window via the production stdio endpoint. No saved images.
"""
import base64
import io
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import runpy
import secrets
from PIL import Image

exe = Path(sys.argv[1]).resolve(strict=True)
fixture = Path(sys.argv[2]).resolve(strict=True)


with tempfile.TemporaryDirectory(prefix='pcmcp-capture-qa-') as root:
    env = dict(os.environ, PC_MCP_DATA_DIR=root, TEMP=root, TMP=root)
    def helper(args, payload=None):
        p = subprocess.run([exe, *args], capture_output=True, input=payload, cwd=root, env=env,
                           creationflags=subprocess.CREATE_NO_WINDOW, timeout=20, check=True)
        return json.loads(p.stdout)
    status = helper(['--display-helper', '--capture-status'])
    if not status['known'] or not status['active'] or not status['unlocked']:
        sys.exit('Requires a local unlocked test session; no capture attempted')
    target = helper(['--automation'], json.dumps({'name':'capture_target', 'arguments':{
        'region':{'x':0,'y':0,'width':1,'height':1}}}).encode())
    assert target.get('route') in ('rdp', 'desktop', 'mixed', 'virtual', 'unknown'), target.get('error')
    if 'displays' in target:
        displays=target['displays']
        assert len(displays)==target['screens'] and sum(d['primary'] for d in displays)==1
        for i,d in enumerate(displays):
            selected=helper(['--automation'],json.dumps({'name':'capture_target','arguments':{'display_index':i}}).encode())
            assert d['index']==i and all(selected[k]==d[k] for k in ('x','y','width','height'))
    print('Monitor selection only, no screen pixels:', target['route'])
    def tool(name,args):
        req = dict(jsonrpc='2.0', id=1, method='tools/call', params=dict(name=name,arguments=args))
        return helper(['--stdio'], json.dumps(req).encode()+b'\n')['result']
    def capture(args):
        return tool('screen_capture',args)
    report=tool('pc_info',{'action':'display_status'})
    assert not report['isError']
    current=json.loads(report['content'][0]['text'])
    assert current['session']==status['session'] and not current['canInstallDevice'] and not current['canRemoveDevice'] and not current['canCloseMonitor']
    assert not current['verified'] and 'outputId' not in current
    assert all(isinstance(current[k],bool) for k in ['devicePresent','deviceOwned','driverBound','driverStarted','monitorPresent',
                                                   'monitorHealthy','legacyDevice','displaySupported','canResumeMonitor','canCloseMonitor','otherMonitorPresent'])
    assert current['driverProvider'] in ('amyuni','unknown','mtt-legacy') and 'compatDriver' not in current
    assert not current['deviceReady'] or current['monitorHealthy']
    for old_mode in ('--auto','--standby','--auto-rdp','--verify-compat'):
        old=subprocess.run([exe,'--display-helper',old_mode],input=b'',capture_output=True,cwd=root,env=env,creationflags=subprocess.CREATE_NO_WINDOW,timeout=5)
        assert old.returncode==1 and not old.stdout
    if not current['ownedPath']:
        check = subprocess.run([exe,'--verify-virtual-display'],capture_output=True,cwd=root,env=env,
                               creationflags=subprocess.CREATE_NO_WINDOW,timeout=10)
        assert check.returncode==1 and json.loads(check.stdout)['error']=='NOT_OWNED_CONSOLE'
    print('OK console preflight: status read-only; no unowned display can pass')
    bad = capture({'display_index':0,'region':{'x':0,'y':0,'width':1,'height':1}})
    assert bad['isError'] and all(x['type']!='image' for x in bad['content'])
    proc = subprocess.Popen([fixture],stdin=subprocess.PIPE,stdout=subprocess.PIPE,env=env,cwd=root,
                            creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        hwnd = int(proc.stdout.readline())
        assert hwnd and proc.poll() is None
        if len(sys.argv)>3:
            subprocess.run([Path(sys.argv[3]).resolve(strict=True),str(hwnd),str(proc.pid)],
                           cwd=root,env=env,creationflags=subprocess.CREATE_NO_WINDOW,timeout=8,check=True)
        target = helper(['--automation'], json.dumps({'name':'capture_target', 'arguments':{'hwnd':hwnd}}).encode())
        assert target['route']=='window' and target['identity']==str(proc.pid)
        # Exercise the actual native frame check as a read-only context probe,
        # never as gui_action. The fixture is entirely outside the desktop.
        binding={k:target[k] for k in ('hwnd','x','y','width','height')}
        binding['pid']=proc.pid
        check_point=dict(tool='gui_action',action='click',x=target['x']+1,y=target['y']+1,_frame_window=binding)
        def context_error():
            r=helper(['--automation'],json.dumps(dict(name='pc_use_context',arguments=check_point)).encode())
            return r['error']
        assert context_error().startswith('POINT_OUTSIDE_WINDOW')
        binding['x']-=10
        assert context_error().startswith('WINDOW_CHANGED')
        print('OK frame window bounds: off-screen and moved-window guard rejected without dispatch')
        # No clicks, key presses or clipboard access: exercise reads and a
        # deliberately stale read-only request against the fixture only.
        tree_args={'action':'ui_tree','hwnd':hwnd,'max_items':4}
        expected = helper(['--automation'],json.dumps({'name':'pc_use_context','arguments':{'tool':'gui_action',**tree_args}}).encode())
        assert expected['hwnd']==hwnd and expected['pid']==proc.pid and expected['session_id']==status['session']
        expected['identity']='stale'
        invalid=helper(['--automation'],json.dumps({'name':'gui_action','arguments':tree_args,'guard':expected}).encode())
        assert invalid['error'].startswith('DESKTOP_CHANGED')
        tree=tool('gui_action',tree_args)
        assert not tree['isError'],tree['content'][0]['text'][:140]
        tree_result=json.loads(tree['content'][0]['text'])
        assert tree_result['hwnd']==hwnd and tree_result['session_id']==status['session']
        assert tree_result['route'] in ('rdp','desktop','virtual','mixed','unknown')
        print('OK PC Use: native UIA target, session binding and stale layout rejection')
        value = capture({'hwnd':hwnd,'max_width':96})
        assert not value['isError'], value['content'][0]['text'][:250]
        meta = json.loads(value['content'][0]['text'])
        assert meta['route']=='window' and meta['backend']=='printwindow' and meta['uniform'] is False
        assert meta['session_id']==status['session'] and meta['waited_for_output'] is False
        img = base64.b64decode(value['content'][1]['data'], validate=True)
        assert img[:8]==b'\x89PNG\r\n\x1a\n' and struct.unpack('>II',img[16:24])==(96,64)
        with Image.open(io.BytesIO(img)) as source:
            rgb=source.convert('RGB')
            assert rgb.getpixel((24,32)) == (0,0,255) and rgb.getpixel((72,32)) == (0,255,0), 'Unexpected test colors'
        print('OK stdio exclusive window: PrintWindow, 96x64, blue and green match, no desktop fallback')
    finally:
        proc.stdin.close()
        proc.wait(timeout=5)

    # Exercise only our own synthetic window. UIA acts on controls, never via
    # global input, foreground activation, the clipboard or desktop pixels.
    with subprocess.Popen([fixture,'--controls'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                          env=env,cwd=root,creationflags=subprocess.CREATE_NO_WINDOW) as proc, \
         subprocess.Popen([exe,'--stdio'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                          env=env,cwd=root,creationflags=subprocess.CREATE_NO_WINDOW) as server:
        hwnd=int(proc.stdout.readline())
        assert hwnd and proc.poll() is None
        try:
            def control(action,expect_error=False,**params):
                args=dict(action=action,hwnd=hwnd,**params)
                req=dict(jsonrpc='2.0',id=3,method='tools/call',params=dict(name='gui_action',arguments=args))
                server.stdin.write(json.dumps(req).encode()+b'\n');server.stdin.flush()
                result=json.loads(server.stdout.readline())['result']
                assert result['isError']==expect_error,result['content'][0]['text'][:350]
                if expect_error: return result['content'][0]['text']
                return json.loads(result['content'][0]['text'])
            def inspect_controls():
                tree=control('ui_tree')
                assert tree['hwnd']==hwnd and tree['backend']=='uia'
                assert all('_identity' not in i for i in tree['elements'])
                items={i['automation_id']:i for i in tree['elements']}
                assert '101' in items and '102' in items,tree
                assert 'invoke' in items['101'].get('actions',[]),tree
                assert 'set_value' in items['102'].get('actions',[]),tree
                assert '103' in items and 'element_id' not in items['103']
                return tree,items
            _,items=inspect_controls()
            old=items['101']['element_id']
            assert control('set_value',element_id=items['102']['element_id'],text='测试AB')['dispatched']
            assert 'ELEMENT_STALE' in control('invoke',True,element_id=old)
            _,items=inspect_controls()
            key=items['101']['element_id']
            assert control('invoke',element_id=key)['dispatched']
            assert 'ELEMENT_STALE' in control('invoke',True,element_id=key)
            tree,_=inspect_controls()
            assert tree['window_title']=='PC-MCP verified one action',tree['window_title']
            print('OK UIA: set_value, invoke, password exclusion, stale and replay rejection, independent verification')
        finally:
            proc.stdin.close();server.stdin.close();proc.wait(timeout=5);server.wait(timeout=5)

    # Keep the same tool name and session binding when called over LAN-style
    # HTTP. The test listener is loopback-only with a throwaway credential.
    qa=runpy.run_path(str(Path(__file__).with_name('native-smoke.py')))
    base=Path(root); data=base/'isolated-http';data.mkdir()
    token=secrets.token_hex(20);port=qa['free_port']();marker='qa-uia-'+secrets.token_hex(6)
    (data/'settings.json').write_text(json.dumps(dict(instanceName=marker,port=port,accessKey=token,
        enabled=True,bindHost='127.0.0.1',lanBinding=None,tunnelMode='none')),encoding='utf8')
    with qa['child'](exe,'--serve',base,qa['environment'](base,data)) as svc, \
         subprocess.Popen([fixture,'--controls'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                          env=env,cwd=root,creationflags=subprocess.CREATE_NO_WINDOW) as proc:
        try:
            hwnd=int(proc.stdout.readline());assert hwnd and proc.poll() is None
            qa['wait_ready'](svc,port,marker)
            def connect(client):
                auth=qa['bearer'](token)
                headers,_=qa['request'](port,'/mcp',qa['initialize'](client),headers=auth)
                return {**auth,'Mcp-Session-Id':headers['Mcp-Session-Id']}
            a,b=connect('first'),connect('second')
            # Only request a synthetic off-screen window. Impossible physical
            # coordinates ensure these negative cases can never send input.
            def from_frame(auth,action,**params):
                req=qa['message']('tools/call',name='gui_action',arguments=dict(action=action,**params))
                result=qa['api'](port,qa['ENDPOINT'],req,headers=auth)['result']
                assert result['isError']
                return result['content'][0]['text']
            def frame():
                req=qa['message']('tools/call',name='screen_capture',arguments=dict(hwnd=hwnd,format='jpeg',max_width=48))
                result=qa['api'](port,qa['ENDPOINT'],req,headers=a)['result']
                assert not result['isError'] and result['content'][1]['mimeType']=='image/jpeg'
                meta=json.loads(result['content'][0]['text'])
                assert meta['frame_input'] and meta['quality']==85 and '_frame_window' not in meta
                return meta['frame_id']
            key=frame()
            invalid=dict(x=2**40,y=2**40,frame_id=key)
            assert 'FRAME_STALE' in from_frame(b,'click',**invalid)
            assert 'FRAME_BOUNDS' in from_frame(a,'click',**invalid)
            assert 'FRAME_STALE' in from_frame(a,'click',**invalid)
            assert 'Unexpected frame arguments' in from_frame(a,'click',_frame_window={},**invalid)
            print('OK HTTP JPEG, frame ownership, invalid coordinate consumption and injection rejection')
            def call(auth,action,**params):
                req=qa['message']('tools/call',name='gui_action',arguments=dict(action=action,hwnd=hwnd,**params))
                result=qa['api'](port,'/mcp',req,headers=auth)['result']
                return result['isError'],result['content'][0]['text']
            def inspect_http():
                error,text=call(a,'ui_tree');assert not error
                t=json.loads(text);assert t['hwnd']==hwnd
                return t['window_title'],{i['automation_id']:i['element_id'] for i in t['elements'] if 'element_id' in i}
            _,ids=inspect_http()
            err,msg=call(b,'invoke',element_id=ids['101']);assert err and 'ELEMENT_STALE' in msg
            assert not call(a,'set_value',element_id=ids['102'],text='测试AB')[0]
            _,ids=inspect_http()
            assert not call(a,'invoke',element_id=ids['101'])[0]
            assert inspect_http()[0]=='PC-MCP verified one action'
            print('OK HTTP UIA: independent sessions, wrong-session rejection and verified control execution')
        finally:
            proc.stdin.close();proc.wait(timeout=5)
