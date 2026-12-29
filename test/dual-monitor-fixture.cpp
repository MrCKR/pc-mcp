// Local QA only: give the production compositor synthetic tiles with real
// monitor origins. Live tests read only the inner rectangle of our own marker.
#include "../native/capture.cpp"
#include <cstdlib>
#include <cstdio>

Frame captureDxgi(HMONITOR,RECT,DWORD){std::abort();}
Frame captureWgc(HMONITOR,HWND,RECT,DWORD){std::abort();}
CaptureOutput captureOutput(const RECT&){std::abort();}
bool remoteDesktopSession(){return GetSystemMetrics(SM_REMOTESESSION)!=0;}

namespace {
constexpr COLORREF colors[]={RGB(35,111,236),RGB(43,211,184),RGB(245,132,54),RGB(190,77,208)};
RECT area{};
HWND initial{};
bool intact(HWND h){
    if(GetForegroundWindow()!=initial || !IsWindowVisible(h) || IsIconic(h))return false;
    RECT actual{};
    if(!GetWindowRect(h,&actual) || !EqualRect(&area,&actual))return false;
    for(LONG x=area.left+8;x<area.right-8;x+=4)
        for(LONG y=area.top+8;y<area.bottom-8;y+=4)
            if(WindowFromPoint({x,y})!=h)return false;
    return true;
}
LRESULT CALLBACK paint(HWND h,UINT msg,WPARAM wp,LPARAM lp){
    if(msg==WM_MOUSEACTIVATE)return MA_NOACTIVATE;
    if(msg==WM_PAINT){
        PAINTSTRUCT ps{};auto dc=BeginPaint(h,&ps);
        for(int i=0;i<4;++i){
            RECT tile{8+i*48,0,8+(i+1)*48,80};
            if(!i)tile.left=0;
            if(i==3)tile.right=208;
            auto brush=CreateSolidBrush(colors[i]);FillRect(dc,&tile,brush);DeleteObject(brush);
        }
        EndPaint(h,&ps);return 0;
    }
    if(msg==WM_TIMER){
        DWORD n=0;
        if(wp==2 || !PeekNamedPipe(GetStdHandle(STD_INPUT_HANDLE),nullptr,0,nullptr,&n,nullptr))DestroyWindow(h);
        else if(n){
            char ch{};DWORD got{};
            if(!ReadFile(GetStdHandle(STD_INPUT_HANDLE),&ch,1,&got,nullptr)||ch!='?'){DestroyWindow(h);return 0;}
            DwmFlush();std::puts(intact(h)?"visible":"stop");std::fflush(stdout);
        }
        return 0;
    }
    if(msg==WM_DESTROY){PostQuitMessage(0);return 0;}
    return DefWindowProcW(h,msg,wp,lp);
}
}

int main(int argc,char** argv) try {
    if(argc!=2 || std::strcmp(argv[1],"--markers"))return 1;
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    if(requireDesktop())return 2;
    std::vector<Monitor> displays;
    if(!EnumDisplayMonitors(nullptr,nullptr,collectMonitor,reinterpret_cast<LPARAM>(&displays)) || displays.size()!=2)return 3;
    std::sort(displays.begin(),displays.end(),[](const auto& a,const auto& b){return a.bounds.left<b.bounds.left;});
    const auto l=displays[0].bounds,r=displays[1].bounds;
    if(l.right!=r.left || l.top!=r.top || l.bottom!=r.bottom || l.bottom-l.top<240 || l.right-l.left<240 || r.right-r.left<240)return 4;
    const LONG seam=r.left,top=l.top+((l.bottom-l.top)/2)-40;
    // No desktop readback for the full canvas: real layout, known synthetic pixels.
    auto composite=compose({l.left,l.top,r.right,r.bottom},displays,[&](HMONITOR m,RECT crop){
        const int w=crop.right-crop.left,h=crop.bottom-crop.top;
        return Frame{w,h,std::vector<BYTE>(byteCount(w,h),static_cast<BYTE>(m==displays[0].handle?29:202))};
    });
    for(int y=0;y<composite.height;++y)for(int x=0;x<composite.width;++x)
        if(composite.pixels[(size_t(y)*composite.width+x)*4]!=(x<seam-l.left?29:202))return 5;
    {
        GraphicsRuntime runtime;
        const auto width=std::min(1920,composite.width);
        const auto height=static_cast<int>(composite.height*(double(width)/composite.width)+0.5);
        const auto boundary=static_cast<int>(double(seam-l.left)*width/composite.width);
        for(bool jpeg:{false,true}){
            auto bytes=encodeImage(composite,width,height,{jpeg});
            Microsoft::WRL::ComPtr<IStream> stream;
            check(CreateStreamOnHGlobal(nullptr,TRUE,stream.GetAddressOf()),"test stream");
            check(stream->Write(bytes.data(),static_cast<ULONG>(bytes.size()),nullptr),"test write");
            check(stream->Seek({},STREAM_SEEK_SET,nullptr),"test seek");
            Gdiplus::Bitmap image(stream.Get());Gdiplus::Color a,b;
            if(image.GetWidth()!=static_cast<UINT>(width)||image.GetHeight()!=static_cast<UINT>(height)||
               image.GetPixel(boundary-5,height/2,&a)!=Gdiplus::Ok||image.GetPixel(boundary+5,height/2,&b)!=Gdiplus::Ok||
               a.GetR()>40 || b.GetR()<190)return 10;
        }
    }
    area={seam-104,top,seam+104,top+80};
    POINT cursor{};
    if(!GetCursorPos(&cursor)||PtInRect(&area,cursor))return 6;
    initial=GetForegroundWindow();
    WNDCLASSW wc{};wc.lpfnWndProc=paint;wc.hInstance=GetModuleHandleW(nullptr);wc.lpszClassName=L"PCMCPLocalDualTest";
    if(!RegisterClassW(&wc))return 7;
    const auto h=CreateWindowExW(WS_EX_TOPMOST|WS_EX_TOOLWINDOW|WS_EX_NOACTIVATE,wc.lpszClassName,L"PC-MCP QA",WS_POPUP,
        area.left,area.top,208,80,nullptr,nullptr,wc.hInstance,nullptr);
    if(!h || !SetTimer(h,1,20,nullptr)||!SetTimer(h,2,12000,nullptr))return 8;
    ShowWindow(h,SW_SHOWNOACTIVATE);UpdateWindow(h);DwmFlush();
    std::printf("%ld %ld %d %d\n",seam,top+8,composite.width,composite.height);std::fflush(stdout);
    MSG msg{};while(GetMessageW(&msg,nullptr,0,0)>0){TranslateMessage(&msg);DispatchMessageW(&msg);}
    return 0;
} catch(...) {return 9;}
