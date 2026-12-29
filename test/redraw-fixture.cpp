// Test-only binary: feed the real rendering routine an isolated test window.
// No production flags bypass the session/desktop checks. No input is sent.
#include "../native/capture.cpp"
#include <cassert>
#include <cstdlib>

// Do not link the GPU or display-manager backends into this fixture. Any
// attempt to grab a real display instead of using the supplied window fails.
Frame captureDxgi(HMONITOR,RECT,DWORD) { std::abort(); }
Frame captureWgc(HMONITOR,HWND,RECT,DWORD) { std::abort(); }
CaptureOutput captureOutput(const RECT&) { std::abort(); }
bool remoteDesktopSession() { return GetSystemMetrics(SM_REMOTESESSION)!=0; }

int main(int argc,char** argv) try {
    if(argc!=3) return 1;
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    const auto window=reinterpret_cast<HWND>(std::strtoull(argv[1],nullptr,10));
    const auto pid=std::strtoul(argv[2],nullptr,10);
    RECT rect{};DWORD owner=0;wchar_t cls[100]{};
    if(!GetWindowThreadProcessId(window,&owner) || !pid || pid!=owner ||
       !GetClassNameW(window,cls,100) || wcscmp(cls,L"PcMcpCaptureFixture") ||
       !GetWindowRect(window,&rect) || rect.right>GetSystemMetrics(SM_XVIRTUALSCREEN) ||
       rect.right-rect.left!=96 || rect.bottom-rect.top!=64) return 2;
    requireDesktop();
    const RECT crop{rect.left+24,rect.top+12,rect.left+72,rect.top+52};
    SurfaceList list{crop,{}};
    if(!surfaceWindow(window,reinterpret_cast<LPARAM>(&list)) || list.items.size()!=1 ||
       list.items.front().window!=window || !list.items.front().printable) return 3;
    auto image=repaint(crop,list.items,[&](const Surface& layer){
        assert(layer.window==window && layer.pid==owner);
        return captureGdi(layer.window,layer.bounds,0);
    });
    assert(image.width==48 && image.height==40);
    for(int y=0;y<40;++y) for(int x=0;x<48;++x){
        const auto* pixel=&image.pixels[(y*48+x)*4];
        assert(pixel[0]==(x<24?255:0) && pixel[1]==(x<24?0:255) && pixel[2]==0);
    }
    std::puts("OK: 1,920 visible pixels match; negative desktop origin; real PrintWindow; crop only");
    return 0;
} catch (const std::exception& e) {std::fprintf(stderr,"%s\n",e.what());return 4;}
