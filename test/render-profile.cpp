// Exercise a hidden instance of the production dialog. Only the isolated
// fixture's own controls are drawn, never the screen or another application.
#define PCMCP_RENDER_FIXTURE
#include "../native/tray.cpp"
#include <cstdio>
#include <io.h>
#include <fcntl.h>
extern "C" char* pcmcp_action(const char*) {return nullptr;}
extern "C" void pcmcp_free(char*) {}

int main() {
    _setmode(_fileno(stdout),_O_BINARY);
    SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    SettingsDialog data{false,L"公司打包机",L"负责 Unity 项目构建、Jenkins 日志排查和安装包管理。",
        L"优先只读检查，先确认是否有构建任务正在运行。\n\n未经确认，不要停止 Jenkins、修改项目文件或重启电脑。"};
    auto layout=data.dialogTemplate();
    auto hwnd=CreateDialogIndirectParamW(GetModuleHandleW(nullptr),&layout.dlg,nullptr,SettingsDialog::proc,reinterpret_cast<LPARAM>(&data));
    if(!hwnd || IsWindowVisible(hwnd)) return 1;
    for(int dpi:{96,120,144}) {
        data.profile.layout({20,20,700,750},dpi);
        if(SettingsDialog::readField(hwnd,101)!=data.name || SettingsDialog::readField(hwnd,102)!=data.description ||
           SettingsDialog::readField(hwnd,103)!=data.instructions) return 2;
    }
    RECT rc{};GetClientRect(hwnd,&rc);
    int w=rc.right,h=rc.bottom;
    BITMAPINFO bitmap{};auto& bi=bitmap.bmiHeader;
    bi.biSize=sizeof(bi);bi.biWidth=w;bi.biHeight=-h;bi.biPlanes=1;bi.biBitCount=32;
    void* pixels=nullptr;
    auto dc=CreateCompatibleDC(nullptr);
    auto dib=CreateDIBSection(dc,&bitmap,DIB_RGB_COLORS,&pixels,nullptr,0);
    if(!dib || !pixels) return 3;
    auto old=SelectObject(dc,dib);
    SendMessageW(hwnd,WM_PRINTCLIENT,(WPARAM)dc,PRF_CLIENT);
    for(auto child=GetWindow(hwnd,GW_CHILD);child;child=GetWindow(child,GW_HWNDNEXT)) {
        RECT area{};GetWindowRect(child,&area);MapWindowPoints(nullptr,hwnd,(POINT*)&area,2);
        if(area.left<0||area.top<0||area.right>w||area.bottom>h) return 4;
        int cw=area.right-area.left,ch=area.bottom-area.top;
        auto part=CreateCompatibleDC(dc);
        auto tile=CreateCompatibleBitmap(dc,cw,ch);
        auto prev=SelectObject(part,tile);
        BitBlt(part,0,0,cw,ch,dc,area.left,area.top,SRCCOPY);
        SendMessageW(child,WM_PRINT,(WPARAM)part,PRF_CLIENT|PRF_ERASEBKGND);
        BitBlt(dc,area.left,area.top,cw,ch,part,0,0,SRCCOPY);
        SelectObject(part,prev);DeleteObject(tile);DeleteDC(part);
    }
    GdiFlush();
    std::fwrite(&w,4,1,stdout);std::fwrite(&h,4,1,stdout);
    std::fwrite(pixels,4,w*h,stdout);
    SelectObject(dc,old);DeleteObject(dib);DeleteDC(dc);
    SetDlgItemTextW(hwnd,101,L"新名称");SetDlgItemTextW(hwnd,102,L"");SetDlgItemTextW(hwnd,103,L"第一行\r\n第二行");
    SettingsDialog::proc(hwnd,WM_COMMAND,IDOK,0);
    if(IsWindow(hwnd)) DestroyWindow(hwnd);
    J expected={{"instanceName","新名称"},{"description",""},{"customInstructions","第一行\n第二行"}};
    return data.changes==expected ? 0 : 5;
}
