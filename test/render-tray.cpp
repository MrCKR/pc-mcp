// Standalone test only: draw the real flyout into memory, without creating a
// visible HWND, touching Explorer or accessing a user's configuration.
#define PCMCP_RENDER_FIXTURE
#include "../native/tray.cpp"
#include <wincodec.h>
#include <cstdio>
#pragma comment(lib,"windowscodecs.lib")
extern "C" char* pcmcp_action(const char*) { return nullptr; }
extern "C" void pcmcp_free(char*) {}
namespace {
int renderFixture(){
    Panel p;
    p.scale = 1.5f;
    constexpr UINT w = width * 3 / 2, h = height * 3 / 2;
    ComPtr<IWICImagingFactory> wic;
    ComPtr<IWICBitmap> raster;
    if (FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&wic))) ||
        FAILED(wic->CreateBitmap(w,h,GUID_WICPixelFormat32bppPBGRA,WICBitmapCacheOnLoad,&raster)) ||
        FAILED(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED,p.factory.GetAddressOf())) ||
        FAILED(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED,__uuidof(IDWriteFactory),reinterpret_cast<IUnknown**>(p.writer.GetAddressOf()))) ||
        FAILED(p.factory->CreateWicBitmapRenderTarget(raster.Get(),RenderTargetProperties(),&p.target)) ||
        FAILED(p.target->CreateSolidColorBrush(ColorF(ink),&p.brush))) return 1;
    J nic = {{"name","以太网"},{"address","192.168.10.18"},{"netmask","255.255.255.0"}};
    p.snap = {{"running",true},{"toolCount",18},{"appVersion","0.2.5"},{"lanInterfaces",J::array({nic})},
        {"settings",{{"enabled",true},{"instanceName","开发电脑"},{"accessKey","example"},{"allowQueryKey",true},
        {"tunnelMode","none"},{"preferredTunnelMode","quick"},{"lanBinding",nic}}},
        {"tunnel",{{"status","stopped"}}},{"localUrl","http://127.0.0.1:17880/mcp"},{"genericJsonSnippet","sample"},
        {"httpEndpoints",J::array({J{{"id","lan"},{"url","http://192.168.10.18:17880/mcp"},{"directUrl","example"}}})}};
    p.display={{"session",2},{"console",1},{"active",true},{"unlocked",true},{"remote",true},{"monitors",1},{"staged",true},
        {"state","missing"},{"driverProvider","amyuni"},{"canInstallDevice",true},{"note","安装后默认不开启，仅在无其他显示器且 AI 需要操作桌面时自动开启。"}};
    // Append public readiness frames without changing the existing frame indices.
    for(int page=0;page<19;page++){
        p.publicTab=page==1 || (page>=13 && page!=16);p.settingsPage=page>=2 && page<13;
        if(page==3) {
            p.update={{"available",true},{"canInstall",true},{"version","0.2.5"}};
            p.updateMessage=L"发现新版本 v0.2.5";
        }
        if(page==4) p.pending=Download;
        if(page==5) {
            p.pending=None;p.update["downloaded"]=true;p.updateMessage=L"已校验  v0.2.5";
        }
        if(page==6) {
            p.update=nullptr;p.updateMessage.clear();p.display["state"]="failed";p.display["canRemoveDevice"]=true;
            p.display["error"]="虚拟显示设备启动失败 · Code 31 · 0xC0000001";
        }
        if(page==7) {
            p.display["state"]="restart-required";p.display["canInstallDevice"]=false;
            p.display["error"]="Windows 要求重启（Code 14），请安排维护窗口。";
        }
        if(page==8) p.display={{"session",2},{"console",1},{"active",true},{"unlocked",true},{"remote",true},{"monitors",1},
            {"staged",true},{"driverProvider","amyuni"},{"driverStarted",true},{"canRemoveDevice",true},{"canCloseMonitor",false},{"state","standby"},{"note","虚拟显示器已安装，当前默认关闭；仅在无其他显示器且 AI 需要操作桌面时自动开启。"}};
        if(page==9){p.display["state"]="device-ready";p.display["monitorPresent"]=true;p.display["canCloseMonitor"]=true;p.display["note"]="虚拟显示器已开启，当前仍在 RDP 会话。";}
        if(page==10){p.display["state"]="on";p.display["width"]=1920;p.display["height"]=1080;p.display["session"]=1;p.display["remote"]=false;p.display["verified"]=true;p.display["canCloseMonitor"]=true;p.display["note"]="独立虚拟屏已开启，空闲 10 分钟或接入其他显示器后自动关闭。";}
        if(page==11){p.display["state"]="legacy";p.display["legacyDevice"]=true;p.display["canCloseMonitor"]=false;p.display["note"]="旧版设备不会被自动替换。";}
        if(page==12)p.display={{"session",1},{"console",1},{"state","unsupported"},{"active",true},{"unlocked",true},{"note","虚拟显示器需要 Windows 10 2004 或更高版本。"}};
        if(page==13){
            p.snap["settings"]["lanBinding"]=nullptr;
            p.snap["settings"]["tunnelMode"]="custom";
            p.snap["settings"]["customPublicUrl"]="https://pc.example.com";
            p.snap["publicMcpUrl"]="";
            p.snap["httpEndpoints"].push_back({{"id","public"},{"url",""},{"directUrl",""}});
            p.snap["tunnel"]={{"mode","custom"},{"status","checking"},{"dynamicUrl",""},
                {"readiness",{{"phase","dns"},{"attempt",1},{"retryIn",0},{"message","正在解析公网域名"}}}};
        }
        if(page==14){
            p.snap["settings"]["lanBinding"]=nic;
            p.snap["tunnel"]["readiness"]={{"phase","service"},{"attempt",1},{"retryIn",0},{"message","正在验证 MCP 入口"}};
        }
        if(page==15)p.snap["tunnel"]["readiness"]={{"phase","retry"},{"attempt",1},{"retryIn",5},{"message","未确认本机响应，5 秒后重试"}};
        if(page==17){
            p.snap["tunnel"]["status"]="running";
            p.snap["tunnel"]["readiness"]={{"phase","ready"},{"attempt",2},{"retryIn",0},{"message","验证通过"}};
            p.snap["publicMcpUrl"]="https://pc.example.com/mcp";
            p.snap["httpEndpoints"][1]={{"id","public"},{"url","https://pc.example.com/mcp"},{"directUrl","https://pc.example.com/mcp?key=example"}};
        }
        if(page==18)p.pending=Reconnect; // Prior running snapshot, before the action returns.
        if(FAILED(p.paint()) || p.hits.empty()) return 2;
        if(p.settingsPage && ((page<=6)!=(p.find(Driver)!=nullptr)))return 12;
        if(p.settingsPage && ((page==9 || page==10)!=(p.find(CloseDisplay)!=nullptr)))return 18;
        if(p.settingsPage && ((page>=6 && page<12)!=(p.find(RemoveDisplay)!=nullptr)))return 6;
        if (page==2 && !p.find(Check)) return 7;
        if (page==3 && (!p.find(Download)||p.find(Install))) return 8;
        if (page==4 && (!p.find(Download)||p.find(Download)->enabled)) return 9;
        if (page==5 && (!p.find(Folder)||!p.find(Install)||p.find(Download))) return 10;
        if(page>=13){
            if(page<=16 && (p.status()!=(page==13 ? L"公网解析中" : page==14 ? L"公网验证中" : L"公网待重试") || !p.error(true).empty()))return 13;
            if(p.live(true)!=(page==17) || p.direct(true)!=(page==17) || p.live(false)!=(page!=13))return 14;
            if(p.publicTab && (!p.find(Reconnect) || p.find(Reconnect)->enabled!=(page!=18)))return 15;
            for(auto id : {Address,Direct,Plain,Json}){
                const auto* hit=p.find(id);
                if(page==16 || page==17){if(!hit || !hit->enabled)return 16;}
                else if(hit)return 17;
            }
        }
        std::vector<unsigned char> buf(w*h*4);
        if(FAILED(raster->CopyPixels(nullptr, w*4, (UINT)buf.size(), buf.data()))) return 3;
        if(std::fwrite(buf.data(),1,buf.size(),stdout)!=buf.size())return 4;
    }
    return 0;
}
}
#include <fcntl.h>
#include <io.h>
int main(){_setmode(_fileno(stdout),_O_BINARY);if(FAILED(CoInitializeEx(nullptr,COINIT_APARTMENTTHREADED)))return 5;
    const int state=renderFixture();CoUninitialize();return state;}
