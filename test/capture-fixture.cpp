// Isolated synthetic window for capture-route.py. No interaction with any
// other process' windows. Exit when the test closes our stdin or after 30s.
#define NOMINMAX
#include <windows.h>
#include <cstdio>
#include <cstring>

static bool stallFirstPrint=false, armed=false;

static LRESULT CALLBACK paint(HWND h, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_COMMAND && LOWORD(wp)==101 && HIWORD(wp)==BN_CLICKED) {
        static int count=0;
        ++count;
        const bool changed=GetWindowTextLengthW(GetDlgItem(h,102))==4;
        SetWindowTextW(h,count==1 && changed ? L"PC-MCP verified one action" : L"PC-MCP unexpected state");
        return 0;
    }
    if (msg == WM_PRINT || msg == WM_PRINTCLIENT || msg == WM_PAINT) {
        if(stallFirstPrint && armed) {
            // Outlast the broker's five-second PrintWindow deadline. Never
            // touch the abandoned HDC. Only this private test window stalls.
            stallFirstPrint=false;
            Sleep(6200);
            if(msg==WM_PAINT)ValidateRect(h,nullptr);
            return 0;
        }
        PAINTSTRUCT ps{};
        auto dc = msg == WM_PAINT ? BeginPaint(h,&ps) : reinterpret_cast<HDC>(wp);
        RECT a{0,0,48,64}, b{48,0,96,64};
        // DWM may satisfy PW_RENDERFULLCONTENT from the composed surface.
        // A uniform first paint forces the non-composited WM_PRINT path.
        auto left = CreateSolidBrush(RGB(0,0,255)), right = CreateSolidBrush(stallFirstPrint?RGB(0,0,255):RGB(0,255,0));
        FillRect(dc,&a,left); FillRect(dc,&b,right);
        GdiFlush();
        DeleteObject(left); DeleteObject(right);
        if (msg == WM_PAINT) EndPaint(h,&ps);
        return 0;
    }
    if (msg == WM_TIMER) {
        DWORD size=0;
        if (wp==2 || !PeekNamedPipe(GetStdHandle(STD_INPUT_HANDLE),nullptr,0,nullptr,&size,nullptr) || size)
            DestroyWindow(h);
        return 0;
    }
    if (msg==WM_DESTROY) { PostQuitMessage(0);return 0; }
    return DefWindowProcW(h,msg,wp,lp);
}

int main(int argc,char** argv) {
    stallFirstPrint=argc==2 && !strcmp(argv[1],"--stall");
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    WNDCLASSW wc{};
    wc.lpfnWndProc=paint; wc.hInstance=GetModuleHandleW(nullptr);
    wc.lpszClassName=L"PcMcpCaptureFixture";
    if (!RegisterClassW(&wc)) return 1;
    const int left=GetSystemMetrics(SM_XVIRTUALSCREEN)-200;
    auto h=CreateWindowExW(WS_EX_TOOLWINDOW|WS_EX_NOACTIVATE,wc.lpszClassName,L"PC-MCP synthetic fixture",
                           WS_POPUP,left,0,96,64,nullptr,nullptr,wc.hInstance,nullptr);
    if (!h || !SetTimer(h,1,100,nullptr) || !SetTimer(h,2,30000,nullptr)) return 2;
    if(argc==2 && !stallFirstPrint) {
        const auto child=WS_CHILD|WS_VISIBLE|WS_TABSTOP;
        if(!CreateWindowW(L"BUTTON",L"Verify",child|BS_PUSHBUTTON,1,1,80,19,h,reinterpret_cast<HMENU>(101),wc.hInstance,nullptr) ||
           !CreateWindowW(L"EDIT",L"",child|ES_AUTOHSCROLL,1,22,80,18,h,reinterpret_cast<HMENU>(102),wc.hInstance,nullptr) ||
           !CreateWindowW(L"EDIT",L"",child|ES_PASSWORD,1,42,80,18,h,reinterpret_cast<HMENU>(103),wc.hInstance,nullptr)) return 3;
    }
    ShowWindow(h,SW_SHOWNOACTIVATE);
    UpdateWindow(h);
    armed=true;
    std::printf("%llu\n",static_cast<unsigned long long>(reinterpret_cast<UINT_PTR>(h)));
    std::fflush(stdout);
    MSG message{};
    while(GetMessageW(&message,nullptr,0,0)>0) DispatchMessageW(&message);
    return 0;
}
