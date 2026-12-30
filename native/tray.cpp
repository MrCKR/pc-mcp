// PC-MCP flyout. Rust owns the service and the returned UTF-8 strings. Only
// this thread touches HWNDs, Direct2D objects, and the displayed snapshot.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include <windowsx.h>
#include <shellapi.h>
#include <d2d1.h>
#include <dwrite.h>
#include <wrl/client.h>
#include <nlohmann/json.hpp>
#include <algorithm>
#include <chrono>
#include <cstring>
#include <future>
#include <map>
#include <memory>
#include <string>
#include <vector>

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "d2d1.lib")
#pragma comment(lib, "dwrite.lib")

extern "C" char* pcmcp_action(const char* utf8_json);
extern "C" void pcmcp_free(char*);
#ifdef PCMCP_RENDER_FIXTURE
static unsigned char pcmcp_update_progress() { return 46; }
static int pcmcp_tray_ready() { return 1; }
static int pcmcp_restart_pending() { return 0; }
#else
extern "C" unsigned char pcmcp_update_progress();
extern "C" int pcmcp_tray_ready();
extern "C" int pcmcp_restart_pending();
#endif

namespace {
using J = nlohmann::json;
using W = std::wstring;
using Microsoft::WRL::ComPtr;
using namespace D2D1;
constexpr wchar_t windowClass[] = L"PC-MCP.Native.Tray";
constexpr UINT trayEvent = WM_APP + 40, showEvent = WM_APP + 42;
constexpr UINT_PTR pollTimer = 1, workTimer = 2, toastTimer = 3, maskTimer = 4;
constexpr int width = 392, height = 416;
constexpr unsigned bg = 0x0c0c0e, card = 0x141418, inset = 0x09090b, border = 0x29292f,
    ink = 0xf4f4f6, muted = 0xa1a1ae, dim = 0x71717e, accent = 0x10b981,
    mint = 0x6ee7b7, amber = 0xfbbf54, red = 0xfa8484, hover = 0x303037;

W wide(const std::string& s) {
    if (s.empty()) return {};
    int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0);
    W out(n, 0);
    if (n) MultiByteToWideChar(CP_UTF8, 0, s.data(), (int)s.size(), out.data(), n);
    return out;
}

// Nullable / absent fields are normal during service startup and shutdown.
const J& field(const J& j, const char* name) {
    static const J empty;
    auto it = j.find(name);
    return it == j.end() ? empty : *it;
}
std::string str(const J& j, const char* name, const char* fallback = "") {
    const auto& v = field(j, name);
    return v.is_string() ? v.get<std::string>() : fallback;
}
W text(const J& j, const char* name) { return wide(str(j, name)); }
bool yes(const J& j, const char* name) {
    const auto& v = field(j, name);
    return v.is_boolean() && v.get<bool>();
}
int number(const J& j, const char* name, int fallback = 0) {
    const auto& v = field(j, name);
    return v.is_number_integer() ? v.get<int>() : fallback;
}

J invoke(J payload) {
    try {
        std::unique_ptr<char, decltype(&pcmcp_free)> reply(pcmcp_action(payload.dump().c_str()), pcmcp_free);
        if (reply) {
            auto parsed = J::parse(reply.get(), nullptr, false);
            if (parsed.is_object()) return parsed;
        }
    } catch (...) {}
    return {{"error", "未收到有效的服务响应，请稍后重试。"}};
}

// A completion is only consumed by the UI timer. No cross-thread HWND or
// pointers in posted messages, including when the user quits during a request.
struct Request {
    std::future<J> result;
    bool active() const { return result.valid(); }
    bool ready() const {
        return active() && result.wait_for(std::chrono::milliseconds(0)) == std::future_status::ready;
    }
    void start(J payload) { result = std::async(std::launch::async, invoke, std::move(payload)); }
};

bool clipboard(HWND owner, const W& s) {
    if (s.empty()) return false;
    const auto bytes = (s.size() + 1) * sizeof(wchar_t);
    HGLOBAL mem = GlobalAlloc(GMEM_MOVEABLE, bytes);
    if (!mem) return false;
    void* data = GlobalLock(mem);
    if (data) {
        std::memcpy(data, s.c_str(), bytes);
        GlobalUnlock(mem);
        if (OpenClipboard(owner)) {
            bool ok = EmptyClipboard() && SetClipboardData(CF_UNICODETEXT, mem);
            CloseClipboard();
            if (ok) return true; // Clipboard now owns mem.
        }
    }
    GlobalFree(mem);
    return false;
}

#include "profile_form.h"

// Let Windows handle IME, selection, paste and password input. Never initialize
// the native EDIT with the existing secret, even when it was revealed earlier.
struct SettingsDialog {
    bool password;
    W name, description, instructions;
    J changes = J::object();
    ProfileForm profile{};

    static W editLines(const W& src) {
        W out;
        for (auto c : src) {
            if (c == L'\n') out += L'\r';
            out += c;
        }
        return out;
    }
    static W readField(HWND dialog, int id) {
        auto edit = GetDlgItem(dialog,id);
        W value(GetWindowTextLengthW(edit)+1, L'\0');
        value.resize(GetWindowTextW(edit,value.data(),static_cast<int>(value.size())));
        value.erase(std::remove(value.begin(),value.end(),L'\r'),value.end());
        return value;
    }
    static std::string utf8(const W& value) {
        if (value.empty()) return {};
        const int size = static_cast<int>(value.size());
        int n = WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,value.data(),size,nullptr,0,nullptr,nullptr);
        if (!n) throw std::runtime_error("Invalid UTF-16");
        std::string result(n,0);
        WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,value.data(),size,result.data(),n,nullptr,nullptr);
        return result;
    }
    static INT_PTR CALLBACK proc(HWND dialog, UINT msg, WPARAM wp, LPARAM lp) {
        constexpr int input = 101, desc = 102, prompt = 103;
        auto state = reinterpret_cast<SettingsDialog*>(GetWindowLongPtrW(dialog,DWLP_USER));
        if (state && !state->password) {
            auto& form=state->profile;
            if (msg==WM_ERASEBKGND) return TRUE;
            if (msg==WM_PAINT || msg==WM_PRINTCLIENT) {
                PAINTSTRUCT ps{};
                auto dc=msg==WM_PAINT?BeginPaint(dialog,&ps):reinterpret_cast<HDC>(wp);
                form.paint(dc);
                if(msg==WM_PAINT) EndPaint(dialog,&ps);
                return TRUE;
            }
            if(msg==WM_DRAWITEM){form.button(*reinterpret_cast<DRAWITEMSTRUCT*>(lp));return TRUE;}
            if(msg==WM_COMMAND && LOWORD(wp)==ProfileForm::closeId){EndDialog(dialog,IDCANCEL);return TRUE;}
            if(msg==WM_COMMAND && LOWORD(wp)>=input && LOWORD(wp)<=prompt &&
                (HIWORD(wp)==EN_SETFOCUS || HIWORD(wp)==EN_KILLFOCUS || HIWORD(wp)==EN_CHANGE)){
                auto f=ProfileForm::fields[LOWORD(wp)-input];
                auto r=form.rect(20,f.top-26,428,f.bottom+1);InvalidateRect(dialog,&r,FALSE);
            }
            if(msg==WM_LBUTTONDOWN && GET_Y_LPARAM(lp)<form.px(65)){
                ReleaseCapture();SendMessageW(dialog,WM_NCLBUTTONDOWN,HTCAPTION,GetMessagePos());return TRUE;
            }
            if(msg==WM_DPICHANGED && form.regular){form.layout(*reinterpret_cast<RECT*>(lp),HIWORD(wp));return TRUE;}
            if(msg==WM_CTLCOLOREDIT || msg==WM_CTLCOLORSTATIC || msg==WM_CTLCOLORDLG){
                const auto dc=reinterpret_cast<HDC>(wp);
                const auto color=msg==WM_CTLCOLOREDIT?ProfileForm::inputBg:ProfileForm::surface;
                SetTextColor(dc,ProfileForm::body);SetBkColor(dc,color);SetDCBrushColor(dc,color);
                return reinterpret_cast<INT_PTR>(GetStockObject(DC_BRUSH));
            }
        }
        if (msg == WM_INITDIALOG) {
            SetWindowLongPtrW(dialog,DWLP_USER,lp);
            auto& data = *reinterpret_cast<SettingsDialog*>(lp);
            SetWindowTextW(dialog,data.password ? L"修改连接密码" : L"编辑 MCP 信息");
            if(!data.password){
                if(!data.profile.init(dialog,data.name,editLines(data.description),editLines(data.instructions))){
                    EndDialog(dialog,IDCANCEL);return TRUE;
                }
#ifndef PCMCP_RENDER_FIXTURE
                SetFocus(GetDlgItem(dialog,input));
#endif
                SendDlgItemMessageW(dialog,input,EM_SETSEL,0,0);
                SendDlgItemMessageW(dialog,input,EM_SCROLLCARET,0,0);
                return FALSE;
            }
            auto control = [&](const wchar_t* cls, const wchar_t* title, DWORD style, int id, RECT pos) {
                MapDialogRect(dialog,&pos);
                HWND child = CreateWindowExW(0,cls,title,WS_CHILD | WS_VISIBLE | style,pos.left,pos.top,
                    pos.right-pos.left,pos.bottom-pos.top,dialog,reinterpret_cast<HMENU>(INT_PTR(id)),GetModuleHandleW(nullptr),nullptr);
                SendMessageW(child,WM_SETFONT,SendMessageW(dialog,WM_GETFONT,0,0),TRUE);
                return child;
            };
            control(L"STATIC",L"保存后旧密码失效。新密码不能含空白字符。",SS_LEFT,0,{10,8,224,22});
            HWND edit = control(L"EDIT",L"",WS_TABSTOP | WS_BORDER | ES_AUTOHSCROLL | ES_PASSWORD,input,{10,25,224,42});
            SendMessageW(edit,EM_SETLIMITTEXT,128,0);
            control(L"BUTTON",L"保存",WS_TABSTOP | BS_DEFPUSHBUTTON,IDOK,{116,52,167,70});
            control(L"BUTTON",L"取消",WS_TABSTOP,IDCANCEL,{173,52,224,70});
            SendMessageW(dialog,DM_SETDEFID,IDOK,0);
            SetFocus(edit);
            SendMessageW(edit,EM_SETSEL,0,-1);
            return FALSE;
        }
        if (msg == WM_CTLCOLORDLG || msg == WM_CTLCOLORSTATIC || msg == WM_CTLCOLOREDIT) {
            auto dc = reinterpret_cast<HDC>(wp);
            COLORREF fill = msg == WM_CTLCOLOREDIT ? RGB(9,9,11) : RGB(20,20,24);
            SetTextColor(dc,RGB(244,244,246));
            SetBkColor(dc,fill);
            SetDCBrushColor(dc,fill);
            return reinterpret_cast<INT_PTR>(GetStockObject(DC_BRUSH));
        }
        if (msg == WM_COMMAND && LOWORD(wp) == IDOK) {
            auto data = reinterpret_cast<SettingsDialog*>(GetWindowLongPtrW(dialog,DWLP_USER));
            if (!data) return TRUE;
            try {
                W value = readField(dialog,input);
                J patch = J::object();
                if (data->password) {
                    if (value.size() < 4 || wcspbrk(value.c_str(),L" \r\n\t")) {
                        MessageBoxW(dialog,L"请输入 4–128 位不含空白字符的密码。",L"PC-MCP",MB_OK | MB_ICONWARNING);
                        return TRUE;
                    }
                    patch["accessKey"] = utf8(value);
                    SecureZeroMemory(value.data(),value.size()*sizeof(wchar_t));
                } else {
                    auto summary = readField(dialog,desc), rules = readField(dialog,prompt);
                    auto length = [](const W& t) {
                        return std::count_if(t.begin(),t.end(),[](wchar_t c){return c < 0xdc00 || c > 0xdfff;});
                    };
                    if (value.find_first_not_of(L" \t\r\n\u3000") == W::npos || value.find(L'\n')!=W::npos || length(value)>64 || length(summary)>500 || length(rules)>4000) {
                        MessageBoxW(dialog,L"名称必填，最多 64 个字符。描述最多 500 个字符，提示词最多 4000 个字符。",L"MCP 信息",MB_OK | MB_ICONWARNING);
                        return TRUE;
                    }
                    if (data->name != value) patch["instanceName"] = utf8(value);
                    if (data->description != summary) patch["description"] = utf8(summary);
                    if (data->instructions != rules) patch["customInstructions"] = utf8(rules);
                }
                data->changes = std::move(patch);
            } catch (...) {
                MessageBoxW(dialog,L"无法读取输入，请检查文字后重试。",L"PC-MCP",MB_OK | MB_ICONWARNING);
                return TRUE;
            }
            EndDialog(dialog,IDOK);
            return TRUE;
        }
        if (msg == WM_CLOSE || (msg == WM_COMMAND && LOWORD(wp) == IDCANCEL)) {
            EndDialog(dialog,IDCANCEL);
            return TRUE;
        }
        return FALSE;
    }
    struct alignas(DWORD) Layout {
        DLGTEMPLATE dlg{};
        WORD menu = 0, cls = 0, title = 0, points = 9;
        wchar_t font[19] = L"Microsoft YaHei UI";
    };
    Layout dialogTemplate() const {
        Layout layout;
        layout.dlg.style = WS_POPUP | DS_CENTER | DS_SETFONT |
            (password ? WS_CAPTION | WS_SYSMENU | DS_MODALFRAME : WS_CLIPCHILDREN);
        layout.dlg.cx = password ? 234 : 270;
        layout.dlg.cy = password ? 80 : 258;
        return layout;
    }
    bool edit(HWND owner) {
        auto layout=dialogTemplate();
        return DialogBoxIndirectParamW(GetModuleHandleW(nullptr),&layout.dlg,owner,proc,reinterpret_cast<LPARAM>(this)) == IDOK;
    }
};

struct Mode { const char* id; const wchar_t* label; };
constexpr Mode modes[] = {{"quick", L"自动临时穿透"}, {"named", L"Cloudflare 固定域名"},
    {"ngrok", L"ngrok"}, {"tailscale", L"Tailscale Funnel"}, {"custom", L"自定义反向代理"}};

W adapterLabel(const J& nic) { return text(nic, "name") + L" · " + text(nic, "address"); }
bool isVirtual(const J& nic) {
    const std::string name = str(nic, "name");
    for (auto p : {"vEthernet", "VMware", "VirtualBox", "vboxnet", "docker", "br-", "virbr", "veth",
                   "tun", "tap", "tailscale", "utun", "wg", "WSL", "Hyper-V", "ZeroTier", "Hamachi", "FlClash"}) {
        if (!_strnicmp(name.c_str(), p, std::strlen(p))) return true;
    }
    return false;
}

enum Id {
    None, Master, Settings, Pin, Hide, EditName, EditKey, Reveal, Rotate, CopyKey, LanTab, PublicTab,
    Lan, Public, Adapter, AllAdapters, Method, Reconnect, Admin, Guide, Address,
    Direct, Plain, Json, Back, AutoStart, Check, Download, Folder, Install, Release, LocalHttp,
    LocalStdio, CloseDisplay, RemoveDisplay, Driver,
    Details, Notice, Quit, OpenPanel, CopyLan, CopyPublic
};
struct Box {
    float x, y, w, h;
    D2D1_RECT_F rect() const { return RectF(x, y, x+w, y+h); }
    bool contains(float px, float py) const { return x <= px && px < x+w && y <= py && py < y+h; }
};
struct Hit { Id id; Box box; W help; bool enabled; };
enum Font { Normal, Bold, Mono, Icon };
enum Align { Left, Center, Right };

class Panel {
    HWND hwnd = nullptr;
    HICON icon = nullptr;
    UINT taskbarCreated = 0;
    bool inTray = false, trayV4 = false, pinned = false, modal = false, positioning = false;
    bool settingsPage = false, publicTab = false, chosenTab = false, reveal = false, allAdapters = false;
    ULONGLONG blurred = 0, nextPoll = 0, nextDisplay = 0;
    W tooltip, toast, fault, updateMessage, displayError;
    bool toastError = false, pendingOn = false;
    Id hot = None, down = None, focus = None, pending = None;
    std::vector<Hit> hits;
    J snap, selected, display, update;
    Request poll, displayPoll, action;
    bool discardPoll = false;

    ComPtr<ID2D1Factory> factory;
    ComPtr<IDWriteFactory> writer;
    ComPtr<ID2D1RenderTarget> target;
    ComPtr<ID2D1SolidColorBrush> brush;
    std::map<int, ComPtr<IDWriteTextFormat>> fonts;
    float scale = 1;

    const J& prefs() const { return field(snap, "settings"); }
    const J& tunnel() const { return field(snap, "tunnel"); }
    bool ready() const { return prefs().is_object() && fault.empty(); }
    bool enabled() const { return yes(prefs(), "enabled"); }
    bool running() const { return yes(snap, "running") && enabled(); }
    bool lanOn() const { return field(prefs(), "lanBinding").is_object(); }
    bool publicOn() const { return str(prefs(), "tunnelMode", "none") != "none"; }
    bool customBind() const { return str(prefs(), "bindHost", "127.0.0.1") != "127.0.0.1"; }
    bool visible() const { return IsWindowVisible(hwnd) != FALSE; }
    bool busy() const { return pending != None; }
    bool changingPublic() const { return pending == Public || pending == Reconnect; }
    bool networkBusy(bool pub) const {
        return pending == Master || pending == Rotate || pending == EditKey || (pub ? changingPublic() : pending == Lan);
    }
    bool checking() const {
        return ready() && running() && publicOn() && str(tunnel(),"status") == "checking" &&
            str(tunnel(),"mode") == str(prefs(),"tunnelMode") && str(snap,"proxyError").empty();
    }
    const wchar_t* checkStage() const {
        auto phase = str(field(tunnel(),"readiness"),"phase");
        return phase == "dns" ? L"解析中" : phase == "retry" ? L"待重试" : L"验证中";
    }
    const Mode& mode() const {
        auto id = str(prefs(), publicOn() ? "tunnelMode" : "preferredTunnelMode");
        for (const auto& m : modes) if (id == m.id) return m;
        return modes[0];
    }
    const J& endpoint(bool pub) const {
        static const J empty;
        if (!ready() || !running() || !(pub ? publicOn() : lanOn())) return empty;
        if (pub && (changingPublic() || str(tunnel(),"status") != "running" ||
                    str(tunnel(),"mode") != str(prefs(),"tunnelMode") || str(snap,"publicMcpUrl").empty())) return empty;
        for (const auto& e : field(snap, "httpEndpoints")) {
            if (str(e, "id") != (pub ? "public" : "lan")) continue;
            if (!pub || str(e,"url") == str(snap,"publicMcpUrl")) return e;
        }
        return empty;
    }
    bool live(bool pub) const { return !str(endpoint(pub), "url").empty(); }
    bool direct(bool pub) const {
        return yes(prefs(), "allowQueryKey") && !str(endpoint(pub), "directUrl").empty();
    }
    W status() const {
        if (!fault.empty()) return L"连接异常";
        if (!ready()) return L"启动中";
        if (pending == Master) return L"切换中";
        if (!enabled()) return L"已暂停";
        if (!running()) return L"服务异常";
        if (changingPublic()) return L"公网切换中";
        if (checking()) return W(L"公网") + checkStage();
        if (live(true) || live(false)) return L"服务运行中";
        if (publicOn()) return error(true).empty() ? L"公网连接中" : L"公网待检查";
        return customBind() ? L"自定义监听" : L"仅本机";
    }
    W error(bool pub) const {
        if (!fault.empty()) return fault;
        auto s = text(snap, "serverError");
        if (!s.empty()) return s;
        if (!enabled()) return {};
        if (!pub) {
            if (customBind()) return L"主服务已自定义监听。请先恢复 --bind 127.0.0.1。";
            return text(snap, "lanError");
        }
        if (checking()) return {};
        s = text(snap, "proxyError");
        if (s.empty() && (publicOn() || str(tunnel(), "status") == "error")) s = text(tunnel(), "error");
        return s;
    }
    std::vector<J> adapters(bool all) const {
        std::vector<J> result;
        for (const auto& a : field(snap, "lanInterfaces"))
            if (a.is_object() && (all || !isVirtual(a))) result.push_back(a);
        if (!all && result.empty()) return adapters(true);
        return result;
    }
    J adapter() const {
        if (lanOn()) return field(prefs(), "lanBinding");
        auto list = adapters(allAdapters);
        if (list.size() == 1) return list.front();
        for (const auto& a : list) if (a == selected) return a;
        return nullptr;
    }

    void redraw() { InvalidateRect(hwnd, nullptr, FALSE); }
    void conceal() { reveal = false; KillTimer(hwnd, maskTimer); redraw(); }
    void hide() {
        conceal();
        if (!inTray) { notify(L"托盘暂不可用，请稍后再试。",true); return; }
        hot = down = focus = None;
        ShowWindow(hwnd, SW_HIDE);
    }
    void show();
    void tray(bool add);
    void trayMenu();
    void notify(W message, bool bad = false);
    void refresh(bool force);
    void submit(Id id, J payload);
    void save(Id id, J patch) { submit(id, {{"action", "save_settings"}, {"settings", std::move(patch)}}); }
    void accept(J value);
    void complete();
    bool confirm(const W& title, const W& body, bool question = true);
    int choose(Id anchor, const std::vector<W>& labels, int checked);
    void copy(const W& value, const W& label);
    void copyEndpoint(Id id, bool pub);
    void command(Id id);
    void key(WPARAM vk);
    void draw();
    HRESULT paint();
    void header();
    void mainView();
    void settingsView();
    void footer();
    void tab(bool pub, float x);
    void network();
    W hint() const;
    void resetTarget() { brush.Reset(); target.Reset(); }
    ID2D1SolidColorBrush* color(unsigned rgb, float alpha = 1) {
        brush->SetColor(ColorF(rgb, alpha));
        return brush.Get();
    }
    void box(Box r, float radius, unsigned fill, unsigned edge = 0) {
        auto rr = RoundedRect(r.rect(), radius, radius);
        target->FillRoundedRectangle(rr, color(fill));
        if (edge) target->DrawRoundedRectangle(rr, color(edge), .8f);
    }
    void dot(float x, float y, float r, unsigned rgb, float alpha = 1) {
        target->FillEllipse(Ellipse(Point2F(x, y), r, r), color(rgb, alpha));
    }
    void label(const W& s, Box r, unsigned rgb = ink, int size = 12, Font font = Normal, Align align = Left);
    const Hit* find(Id id) const {
        for (const auto& h : hits) if (h.id == id) return &h;
        return nullptr;
    }
    Id hit(LPARAM point) const {
        for (const auto& h : hits)
            if (h.box.contains(GET_X_LPARAM(point)/scale, GET_Y_LPARAM(point)/scale)) return h.id;
        return None;
    }
    bool region(Id id, Box r, const W& help, bool active) {
        hits.push_back({id, r, help, active});
        return active && (hot == id || focus == id);
    }
    void button(Id id, Box r, const W& title, bool active = true, bool primary = false, const W& help = {});
    void link(Id id, Box r, const W& title, bool active = true, const W& help = {});
    void glyph(Id id, Box r, const W& symbol, const W& help, bool active = true, bool checked = false);
    void toggle(Id id, float x, float y, bool on, bool active, const W& help);
    void selectBox(Id id, Box r, const W& title, bool active, const W& help);
    LRESULT message(UINT msg, WPARAM wp, LPARAM lp);
    static LRESULT CALLBACK procedure(HWND w, UINT msg, WPARAM wp, LPARAM lp);
public:
    int run();
#ifdef PCMCP_RENDER_FIXTURE
    friend int renderFixture();
#endif
};

void Panel::label(const W& s, Box r, unsigned rgb, int size, Font font, Align align) {
    if (s.empty()) return;
    auto& fmt = fonts[1000 * font + size];
    if (!fmt) {
        auto family = font == Icon ? L"Segoe MDL2 Assets" : font == Mono ? L"Consolas" : L"Microsoft YaHei UI";
        auto weight = font == Bold ? DWRITE_FONT_WEIGHT_BOLD : DWRITE_FONT_WEIGHT_NORMAL;
        if (FAILED(writer->CreateTextFormat(family, nullptr, weight, DWRITE_FONT_STYLE_NORMAL,
                DWRITE_FONT_STRETCH_NORMAL, (float)size, L"zh-cn", fmt.GetAddressOf()))) return;
        fmt->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
        fmt->SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
        ComPtr<IDWriteInlineObject> dots;
        DWRITE_TRIMMING trim{DWRITE_TRIMMING_GRANULARITY_CHARACTER, 0, 0};
        if (SUCCEEDED(writer->CreateEllipsisTrimmingSign(fmt.Get(), dots.GetAddressOf()))) fmt->SetTrimming(&trim, dots.Get());
    }
    fmt->SetTextAlignment(align == Center ? DWRITE_TEXT_ALIGNMENT_CENTER :
        align == Right ? DWRITE_TEXT_ALIGNMENT_TRAILING : DWRITE_TEXT_ALIGNMENT_LEADING);
    target->DrawText(s.data(), (UINT32)s.size(), fmt.Get(), r.rect(), color(rgb), D2D1_DRAW_TEXT_OPTIONS_CLIP);
}

void Panel::button(Id id, Box r, const W& title, bool active, bool primary, const W& help) {
    const bool over = region(id, r, help, active);
    unsigned fill = !active ? 0x1c1c21 : primary ? (over ? 0xd6d6df : ink) : (over ? hover : 0x232328);
    if (over && down == id) fill = primary ? 0xbebec6 : 0x3c3c46;
    box(r, 6, fill, active && primary ? 0 : 0x34343a);
    label(title, r, !active ? dim : primary ? inset : ink, 11, Bold, Center);
}
void Panel::link(Id id, Box r, const W& title, bool active, const W& help) {
    const bool over = region(id, r, help, active);
    label(title, r, !active ? dim : over ? (id == Quit ? red : ink) : muted, 11, Normal, Center);
}
void Panel::glyph(Id id, Box r, const W& symbol, const W& help, bool active, bool checked) {
    bool over = region(id, r, help, active);
    if (over || checked) box(r, 5, over ? hover : 0x25252c);
    label(symbol, r, !active ? dim : checked ? mint : over ? ink : muted, 13, Icon, Center);
    if (id == Reveal && !reveal)
        target->DrawLine(Point2F(r.x+6, r.y+6), Point2F(r.x+r.w-6, r.y+r.h-6), color(muted), 1.3f);
}
void Panel::toggle(Id id, float x, float y, bool on, bool active, const W& help) {
    bool over = region(id, {x-4,y-5,38,27}, help, active);
    box({x,y,30,17}, 8.5f, on ? (!active ? 0x216050 : over ? 0x14ce94 : accent) : over ? 0x63636c : 0x44444c);
    dot(x + (on ? 21.5f : 8.5f), y+8.5f, 5.9f, active ? 0xffffff : muted);
}
void Panel::selectBox(Id id, Box r, const W& title, bool active, const W& help) {
    bool over = region(id, r, help, active);
    box(r, 6, inset, over ? dim : border);
    label(title, {r.x+10,r.y,r.w-34,r.h}, active ? ink : muted, 12);
    label(L"\xE70D", {r.x+r.w-23,r.y,21,r.h}, active ? ink : dim, 10, Icon, Center);
}

void Panel::header() {
    box({0,0,width,44}, 0, 0x131316);
    box({0,44,width,1}, 0, border);
    bool external = !checking() && !changingPublic() && (live(true) || live(false));
    unsigned state = !fault.empty() || (enabled() && !running()) ? red : external ? accent : running() ? ink : dim;
    dot(18,22,8,state,.05f);
    dot(18,22,5.5f,state,.10f);
    dot(18,22,3.6f,state);
    label(L"PC-MCP", {30,0,57,44}, ink, 13, Bold);
    box({88,13,70,18}, 9, external ? 0x102a24 : 0x212126);
    label(status(), {88,13,70,18}, external ? mint : state == red ? red : muted, 11, Normal, Center);
    toggle(Master,257,14, pending == Master ? pendingOn : enabled(), ready() && !busy(), L"暂停或恢复全部 MCP 服务");
    glyph(Settings, {293,9,26,26}, L"\xE713", L"设置与本机配置", true, settingsPage);
    glyph(Pin, {323,9,26,26}, pinned ? L"\xE77A" : L"\xE718", pinned ? L"取消固定" : L"固定面板，失焦后保持显示", true, pinned);
    glyph(Hide, {353,9,26,26}, L"\xE711", L"收起到托盘 · Esc");
}

void Panel::tab(bool pub, float x) {
    bool on = pub ? publicOn() : lanOn();
    bool switching = pending == Master || (pub ? changingPublic() : pending == Lan);
    bool ok = live(pub) && !switching;
    bool bad = !error(pub).empty();
    bool current = pub == publicTab;
    auto caption = switching ? L"切换中" : !ready() ? L"未就绪" : !enabled() && on ? L"已暂停" :
        ok ? L"已开启" : bad ? L"请检查" : !on ? L"已关闭" : pub && checking() ? checkStage() : L"连接中";
    unsigned tone = ok ? mint : switching || bad || (enabled() && on) ? amber : muted;
    Box r{x,113,177,31};
    bool over = region(pub ? PublicTab : LanTab, r, L"切换页签不会改变连接状态", true);
    if (current || over) box(r, 6, current ? 0x27272f : 0x18181e, current ? 0x3c3c45 : 0);
    dot(x+49,128.5f,3,ok ? accent : tone == amber ? amber : dim);
    label(pub ? L"公网" : L"局域网", {x+56,113,39,31}, current ? ink : muted, 12, current ? Bold : Normal, Center);
    label(caption, {x+100,113,44,31}, tone, 10);
}

void Panel::mainView() {
    box({13,56,366,43}, 10, card, border);
    if (region(EditName,{20,63,132,29},L"编辑名称、描述和提示词",ready() && !busy())) box({20,63,132,29},5,hover);
    if (region(EditKey,{164,63,132,29},L"修改连接密码",ready() && !busy())) box({164,63,132,29},5,hover);
    label(L"名称", {24,56,27,43}, muted, 11);
    label(ready() ? text(prefs(),"instanceName") : L"—", {52,56,80,43});
    label(L"\xE70F",{133,56,16,43},hot==EditName?mint:muted,11,Icon,Center);
    box({156,67,1,21}, 0, border);
    label(L"密码", {168,56,26,43}, muted, 11);
    bool key = ready() && !str(prefs(),"accessKey").empty() && pending != Rotate && pending != EditKey;
    label(!key ? L"—" : reveal ? text(prefs(),"accessKey") : L"••••••••••",
          {195,56,101,43}, ink, 12, Mono);
    glyph(Reveal, {298,65,24,25}, L"\xE7B3", reveal ? L"隐藏密码" : L"显示密码 · 30 秒后自动隐藏", key, reveal);
    glyph(Rotate, {323,65,24,25}, L"\xE72C", L"重新生成连接密码", ready() && !busy());
    glyph(CopyKey, {348,65,24,25}, L"\xE8C8", L"复制连接密码", key);
    box({13,109,366,39}, 9, inset, border);
    tab(false,17);
    tab(true,198);
    network();
}

W Panel::hint() const {
    if (!ready()) return L"正在读取本机服务状态…";
    if (!enabled()) return L"服务已暂停。恢复后会按原设置开启访问。";
    if (!running()) return L"本机服务未就绪，请检查端口和服务配置。";
    if (!publicTab) {
        const J& denial = field(snap,"lanDenial");
        if (lanOn() && denial.is_object()) {
            auto code = str(denial,"code");
            return L"已拒绝 " + text(denial,"clientIp") + (code == "lan_origin_denied" ? L" · 请使用原生 MCP 客户端" :
                code == "lan_peer_denied" ? L" · 来源不是私网 IPv4" : L" · 监听配置已改变，请重新连接");
        }
        if (adapters(allAdapters).empty() && !lanOn()) return L"未找到可用的私网 IPv4，请检查网络连接。";
        if (!adapter().is_object()) return L"请选择一张可信网卡，再打开局域网开关。";
        return L"私网跨网段可凭 Key 直连 · HTTP 明文传输，仅限可信网络。";
    }
    const std::string id = mode().id;
    if (id == "custom") return L"反代上游：127.0.0.1:" + std::to_wstring(number(prefs(),"proxyPort",17881)) + L" · 切勿指向主端口。";
    if (publicOn()) return L"关闭公网后可更换穿透方式，不影响局域网。";
    if (id == "quick") return L"临时地址可能随重连改变，请妥善保管连接密码。";
    if (id == "tailscale") return L"请先在本机登录 Tailscale 并允许 Funnel。";
    return id == "named" ? L"请在管理面板绑定域名，或配置已有隧道。" : L"请在管理面板填写 ngrok Authtoken 和可选的静态域名。";
}

void Panel::network() {
    const bool pub = publicTab, on = pub ? publicOn() : lanOn();
    const auto ep = endpoint(pub);
    const auto m = mode();
    const std::string method = m.id;
    bool changing = pending == (pub ? Public : Lan);
    bool allowed = ready() && enabled() && !busy();
    const auto issue = error(pub);
    bool verifying = pub && checking() && !changingPublic() && pending != Master && issue.empty();
    bool hasUrl = live(pub) && !networkBusy(pub);
    bool hasDirect = hasUrl && direct(pub);
    box({13,159,366,211},10,card,border);
    label(pub ? L"公网穿透" : L"局域网直连", {26,166,83,29}, ink, 13, Bold);
    if (pub) link(Guide, {87,168,36,25}, L"说明");
    W meta;
    if (!ready()) meta = L"未就绪";
    else if (!enabled()) meta = L"已暂停";
    else if (changing) meta = L"切换中…";
    else if (!issue.empty()) meta = !pub && customBind() ? L"自定义监听" : L"请检查";
    else if (!on) meta = L"已关闭";
    else if (!pub) meta = live(false) ? L"正在监听" : L"未连接";
    else if (pending == Reconnect) meta = method == "custom" ? L"重新验证中…" : L"重新连接中…";
    else if (verifying) meta = checkStage();
    else if (yes(tunnel(),"installing") || yes(tunnel(),"installingNgrok")) {
        auto progress = number(tunnel(),yes(tunnel(),"installing") ? "installProgress" : "ngrokInstallProgress");
        meta = progress > 0 ? L"下载组件 " + std::to_wstring(progress) + L"%" : L"下载组件…";
    } else if (!live(true)) meta = L"正在连接…";
    else if (method == "custom") meta = L"反代入口已验证";
    else {
        W provider = m.label;
        if (method == "quick") {
            auto url = str(ep,"url");
            provider = url.find(".pinggy") != std::string::npos ? L"Pinggy" :
                url.find(".trycloudflare.com") != std::string::npos ? L"Cloudflare" : L"临时隧道";
        }
        meta = provider + L" · 已连通";
    }
    label(meta, {126,166,201,29}, issue.empty() ? muted : amber, 11, Normal, Right);
    if (pub) {
        toggle(Public,334,172,changing ? pendingOn : on, allowed && (on || running()), L"独立开启或关闭公网访问");
        label(L"穿透方式", {26,202,53,29}, muted, 11);
        selectBox(Method, {81,202,204,29}, m.label, allowed && !on, on ? L"关闭公网后可更换穿透方式" : L"选择公网穿透方式");
        if (on) {
            button(Reconnect, {293,203,72,27}, method == "custom" ? L"重新验证" : hasUrl && method == "quick" ? L"更换地址" : L"重连",
                allowed && running() && str(tunnel(),"status") != "starting", false,
                method == "custom" ? L"仅重新验证入口，不影响外部反代" : L"重新连接公网隧道");
        } else button(Admin, {293,203,72,27}, L"配置 ↗", !busy(), false, L"在本机管理面板配置公网凭据");
    } else {
        auto list = adapters(allAdapters);
        const auto nic = adapter();
        bool showAll = !on && adapters(false).size() != adapters(true).size();
        toggle(Lan,334,172,changing ? pendingOn : on, allowed && (on || (running() && !customBind() && nic.is_object())),
            nic.is_object() ? L"仅允许可信私网访问" : L"请先选择一张可信网卡");
        label(L"网卡", {26,202,33,29}, muted, 11);
        const W name = nic.is_object() ? adapterLabel(nic) : list.empty() ? L"未找到可用的私网 IPv4" : L"请选择可信网卡";
        if (list.size() > 1 && !on) {
            selectBox(Adapter, {62,202,showAll ? 225.f : 303.f,29}, name, allowed && !customBind(), name);
        } else {
            label(name, {62,202,showAll ? 225.f : 303.f,29}, ink, 12, Normal, Right);
        }
        if (showAll) link(AllAdapters, {290,202,77,29}, allAdapters ? L"隐藏虚拟网卡" : L"全部网卡", allowed);
    }
    box({26,243,339,1},0,border);
    if (hasUrl) {
        bool over = region(Address, {26,256,339,36}, hasDirect ? L"点击复制完整直连地址（含密码）" : L"点击复制纯地址", true);
        box({26,256,339,36},6,inset,over ? dim : border);
        W url = text(ep,"url");
        if (hasDirect) url = reveal ? text(ep,"directUrl") : url + L"?key=••••••••";
        label(url, {36,256,319,36}, ink, 12, Mono);
        button(Direct, {26,301,122,27}, L"复制直连地址", hasDirect, true, hasDirect ? L"完整 URL 包含连接密码" : L"已禁用 URL 密码，请使用 JSON 或纯地址");
        button(Plain, {155,301,102,27}, L"复制纯地址", true, false, L"地址不含密码，需另行配置认证");
        button(Json, {264,301,101,27}, L"复制 JSON", true, false, L"HTTP MCP 配置，含 Bearer 密码");
    } else if (verifying) {
        auto message = text(field(tunnel(),"readiness"),"message");
        label(message.empty() ? L"正在验证公网入口" : message, {26,257,339,28}, ink, 13, Bold, Center);
        label(L"公网可能已开放，验证通过后显示地址。", {26,286,339,25}, muted, 11, Normal, Center);
    } else {
        W empty = !ready() ? status() : !enabled() ? L"服务已暂停" : !issue.empty() ? L"连接不可用" :
            networkBusy(pub) ? L"正在应用设置…" : on ? L"等待连接地址…" : pub ? L"公网访问未开启" : L"局域网直连未开启";
        label(empty, {26,257,339,28}, ink, 13, Bold, Center);
        W explain = !enabled() ? L"使用顶部总开关恢复服务" : !issue.empty() ? L"点击下方提示查看详情" :
            on || networkBusy(pub) ? L"连接就绪后将自动显示地址" : pub ? L"选择穿透方式后，打开右上方开关" : L"确认网卡后，打开右上方开关";
        label(explain, {26,286,339,25}, muted, 11, Normal, Center);
    }
    auto note = issue.empty() ? hint() : issue;
    bool over = region(Details, {26,334,339,28}, L"查看完整提示", true);
    label(note, {26,334,339,28}, over ? ink : issue.empty() ? muted : red, 11);
}

void Panel::settingsView() {
    link(Back, {12,50,51,28}, L"← 返回");
    label(L"设置", {71,50,60,28}, ink, 13, Bold);
    link(Admin, {239,50,143,28}, L"高级设置与调用记录 ↗", !busy(), L"在默认浏览器中打开本机管理面板");
    box({13,83,366,85},10,card,border);
    label(L"开机自动启动", {26,85,180,36}, ink, 12, Bold);
    toggle(AutoStart,334,95,yes(prefs(),"autoStart"),ready() && !busy(),L"登录 Windows 后静默启动");
    box({26,122,339,1},0,border);
    bool available = yes(update,"available") && yes(update,"canInstall") && !str(update,"version").empty();
    bool downloaded = available && yes(update,"downloaded");
    bool manual = yes(update,"available") && !available;
    W version = updateMessage.empty() ? L"PC-MCP  v" + text(snap,"appVersion") : updateMessage;
    if(pending==Download) {
        const auto percent=pcmcp_update_progress();
        version=percent>=99?L"正在校验更新包…": L"正在下载  " + std::to_wstring(percent) + L"%";
        box({26,155,162,2},1,border);
        if(percent) box({26,155,1.62f*percent,2},1,mint);
    }
    label(version, {26,124,171,41}, available ? mint : muted, 11);
    link(downloaded ? Folder : manual ? Check : Release,{195,128,71,33},
         downloaded ? L"打开目录" : manual ? L"重新检查" : L"发布页 ↗",!busy());
    const auto primary=downloaded?Install:available?Download:manual?Release:Check;
    button(primary,{270,132,95,26},downloaded?L"安装并重启":available?L"下载新版":manual?L"前往发布页":L"检查更新",
        !busy(),available,primary==Download?L"仅下载和校验，不中断当前服务":L"");
    box({13,177,366,63},10,card,border);
    label(L"本机 MCP 配置", {26,183,128,27}, ink, 12, Bold);
    button(LocalHttp, {161,185,98,26}, L"复制 HTTP", ready() && !networkBusy(false) && !str(snap,"localUrl").empty(), false, L"复制本机 HTTP JSON（含密码）");
    button(LocalStdio, {266,185,99,26}, L"复制 stdio", ready() && !str(snap,"genericJsonSnippet").empty(), false, L"复制本机 stdio JSON");
    label(L"仅适用于本机。HTTP 配置含密码，请勿公开分享。", {26,211,339,24}, muted, 11);
    box({13,249,366,121},10,card,border);
    label(L"虚拟显示器", {26,254,78,26}, ink, 12, Bold);
    box({298,260,67,19},9,0x102a24);
    label(yes(display,"legacyDevice")?L"旧版设备":str(display,"driverProvider")=="amyuni"?L"Amyuni":L"系统设备", {298,260,67,19}, mint, 10, Normal, Center);
    auto state = str(display,"state");
    bool staged = yes(display,"staged"), on = state == "on";
    bool valid = number(display,"session",-1) > 0;
    bool local = valid && !yes(display,"remote") && number(display,"console",-1) == number(display,"session");
    const bool allow=valid && !busy() && !displayPoll.active();
    const bool install=yes(display,"canInstallDevice"),closeBtn=yes(display,"canCloseMonitor"),remove=yes(display,"canRemoveDevice");
    W session = !valid ? L"未获取到桌面状态" : local ? L"本地控制台" : yes(display,"remote") ? L"远程桌面 RDP" : L"非控制台会话";
    if (valid) {
        session += !yes(display,"active") ? W(L" · 非活动") : !yes(display,"unlocked") ? W(L" · 已锁定或未知") :
            L" · " + std::to_wstring(number(display,"monitors")) + L" 块可见屏幕";
        session += yes(display,"driverStarted") ? L" · 驱动运行中" : staged ? L" · 驱动包已就绪" : L" · 未安装驱动";
    }
    label(session, {26,282,339,20}, muted, 11);
    if (closeBtn) button(CloseDisplay,remove?Box{217,304,82,27}:Box{283,304,82,27},L"关闭虚拟屏",allow,false,L"立即关闭当前虚拟显示器，保留驱动待命");
    else if (install) button(Driver,remove?Box{237,304,60,27}:Box{249,304,116,27},remove?L"修复":L"安装虚拟显示器",allow,true);
    if (remove) button(RemoveDisplay,{305,304,60,27},L"卸载",allow,false,L"只卸载 PC-MCP 的虚拟显示设备，不移除驱动包");
    W detail = on ? (yes(display,"verified") ? L"独立虚拟屏 · 运行中" : L"独立虚拟屏已开启") :
        state=="device-ready" ? L"虚拟屏已开启" : state=="standby" ? L"已安装 · 未开启" :
        state=="restart-required" ? L"等待 Windows 重启" : state=="failed" ? L"虚拟设备未就绪" :
        state=="unsupported" ? L"系统版本不支持" : state=="legacy" ? L"旧版设备 · 仅支持卸载" :
        state=="conflict" ? L"其他设备正在占用" : state=="missing" ? L"未安装虚拟显示器" : L"正在检测设备";
    if(on && number(display,"width")>0 && number(display,"height")>0)
        detail=std::to_wstring(number(display,"width"))+L" × "+std::to_wstring(number(display,"height"))+(yes(display,"verified")?L" · 已开启":L" · 运行中");
    const float detailWidth = closeBtn && remove ? 186.f : 209.f;
    if (valid) label(detail,{26,305,detailWidth,25},on||state=="device-ready"||state=="standby"?mint:ink,12);
    W note = displayError.empty() ? text(display,"error") : displayError;
    if(note.empty()) note=text(field(display,"driver_error"),"message");
    if(note.empty() && display.contains("resume_error")) note=text(display,"note");
    bool warning = !note.empty();
    if (note.empty()) note=text(display,"note");
    if (pending == Driver) note = L"正在安装虚拟显示驱动，请留意 Windows 授权提示…";
    else if (pending==CloseDisplay) note=L"正在关闭当前虚拟显示器…";
    else if (pending==RemoveDisplay) note=L"正在卸载本程序的虚拟显示设备…";
    else if (displayPoll.active() && !valid) note = L"正在检测桌面环境…";
    region(Details, {26,336,339,28}, note, true);
    label(note, {26,336,339,28}, warning ? amber : on ? mint : muted, 11);
}

void Panel::footer() {
    box({0,382,width,1},0,border);
    W info = ready() ? std::to_wstring(number(snap,"toolCount")) + L" 个工具  ·  v" + text(snap,"appVersion") : status();
    unsigned tone = muted;
    if (auto h = find(hot == None ? focus : hot); h && !h->help.empty()) info = h->help;
    if (busy()) {
        info = pending == Check ? L"正在检查更新…" : pending == Download ? L"正在下载并校验，不会自动重启" : pending == Install ? L"正在核验并准备重启…" :
            pending == Admin ? L"正在打开本机管理面板…" : pending == Driver ? L"正在等待 Windows 授权…" : L"正在处理…";
        tone = amber;
    }
    if (!toast.empty()) {
        info = toast;
        tone = toastError ? red : mint;
        if (toastError && region(Notice,{14,384,325,31},L"查看完整错误信息",true)) tone = ink;
    }
    label(info, {14,384,325,31}, tone, 10);
    link(Quit, {345,384,40,31}, L"退出", pending != Install, L"退出 PC-MCP 并停止服务");
}

void Panel::draw() {
    RECT rc{};
    GetClientRect(hwnd, &rc);
    if (rc.right <= 0 || rc.bottom <= 0) return;
    scale = std::min(float(rc.right)/width, float(rc.bottom)/height);
    if (!target) {
        auto props = RenderTargetProperties(D2D1_RENDER_TARGET_TYPE_SOFTWARE);
        auto win = HwndRenderTargetProperties(hwnd, SizeU(rc.right, rc.bottom));
        ComPtr<ID2D1HwndRenderTarget> windowTarget;
        if (FAILED(factory->CreateHwndRenderTarget(props, win, windowTarget.GetAddressOf()))) return;
        target = windowTarget;
        if (FAILED(target->CreateSolidColorBrush(ColorF(ink), brush.GetAddressOf()))) { resetTarget(); return; }
    }
    if (FAILED(paint())) { resetTarget(); redraw(); }
}

HRESULT Panel::paint() {
    target->SetDpi(scale*96, scale*96);
    target->BeginDraw();
    target->Clear(ColorF(bg));
    hits.clear();
    header();
    if (settingsPage) settingsView(); else mainView();
    footer();
    if (auto f = find(focus); f && f->enabled) target->DrawRoundedRectangle(RoundedRect(f->box.rect(),5,5),color(mint),1);
    target->DrawRectangle(RectF(.5f,.5f,width-.5f,height-.5f),color(border));
    return target->EndDraw();
}

void Panel::notify(W message, bool bad) {
    // Do not send raw service errors, URLs, or credentials to Windows history.
    toast = std::move(message);
    toastError = bad;
    SetTimer(hwnd, toastTimer, bad ? 6200 : 2300, nullptr);
    redraw();
    if (visible() || !inTray) return;
    NOTIFYICONDATAW n{};
    n.cbSize = sizeof(n);
    n.hWnd = hwnd;
    n.uID = 1;
    n.uFlags = NIF_INFO;
    n.dwInfoFlags = (bad ? NIIF_WARNING : NIIF_INFO) | NIIF_NOSOUND;
    wcscpy_s(n.szInfoTitle,L"PC-MCP");
    wcsncpy_s(n.szInfo,bad ? L"操作未完成，请打开面板查看。" : toast.c_str(),_TRUNCATE);
    Shell_NotifyIconW(NIM_MODIFY,&n);
}

void Panel::refresh(bool force) {
    ULONGLONG now = GetTickCount64();
    if (!poll.active() && (force || now >= nextPoll)) {
        nextPoll = now + (visible() ? 2500 : 10000);
        discardPoll = false;
        poll.start({{"action","status"}});
        SetTimer(hwnd,workTimer,75,nullptr);
    }
    if (settingsPage && visible() && !busy() && !displayPoll.active() && (force || now >= nextDisplay)) {
        auto state = str(display,"state");
        nextDisplay = now + (state=="checking" || state=="starting" ? 2000 : 8000);
        displayPoll.start({{"action","display_status"}});
        SetTimer(hwnd,workTimer,75,nullptr);
        redraw();
    }
}

void Panel::submit(Id id, J payload) {
    if (busy()) return;
    toast.clear();
    // Polling can observe a saved switch before its long-running action returns.
    // Remember the requested state rather than inverting each new snapshot.
    pendingOn = id == Master ? !enabled() : id == Public ? !publicOn() : !lanOn();
    action.start(std::move(payload));
    pending = id;
    if (networkBusy(false) || changingPublic()) conceal();
    SetTimer(hwnd, workTimer,75,nullptr);
    redraw();
}

void Panel::accept(J value) {
    if (!field(value,"settings").is_object()) {
        fault = text(value,"error");
        if (fault.empty()) fault = L"无法获取服务状态，请稍后重试。";
        conceal();
    } else {
        fault.clear();
        if (str(prefs(),"accessKey") != str(field(value,"settings"),"accessKey")) conceal();
        snap = std::move(value);
        if (!chosenTab) { publicTab = !lanOn() && publicOn(); chosenTab = true; }
        if (lanOn()) {
            selected = field(prefs(),"lanBinding");
            if (isVirtual(selected)) allAdapters = true;
        }
    }
    tray(false);
    redraw();
}

void Panel::complete() {
    if (modal) return; // Menu / confirmation still refers to the previous snapshot.
    if (pending==Download && visible() && settingsPage) redraw();
    if (poll.ready()) {
        auto value = poll.result.get();
        if (!discardPoll) accept(std::move(value));
        else nextPoll = 0;
    }
    if (displayPoll.ready()) {
        display = displayPoll.result.get();
        displayError.clear();
        redraw();
    }
    if (action.ready()) {
        auto id = pending;
        pending = None;
        auto value = action.result.get();
        auto err = text(value,"error");
        if (id == Driver || id == CloseDisplay || id == RemoveDisplay) {
            if (value.contains("state")) display = value;
            displayError = err;
            nextDisplay = GetTickCount64() + (err.empty() ? 1500 : 8000);
            if (!err.empty()) notify(err,true);
            else if (id == Driver && yes(value,"driverStarted") && !yes(value,"monitorPresent")) notify(L"虚拟显示器已安装，当前默认关闭");
            else if (id == CloseDisplay && !yes(value,"monitorPresent")) notify(L"虚拟显示器已关闭，驱动保留待命");
            else if (id == RemoveDisplay && !yes(value,"devicePresent")) notify(L"虚拟显示设备已卸载，保留驱动包");
        } else if (id == Check || id == Download || id == Install) {
            if (!err.empty()) {
                updateMessage = id==Check ? L"检查失败" : id==Download ? L"下载失败，请重新检查" : L"未安装，请重新检查";
                update=nullptr;
                notify(err,true);
            } else if (id == Install) {
                if (yes(value,"restarting")) { DestroyWindow(hwnd); return; }
                updateMessage = L"更新已取消";
            } else if (id == Download) {
                if(yes(value,"downloaded") && str(value,"version")==str(update,"version")) {
                    update["downloaded"]=true;
                    updateMessage=L"已校验  v"+text(update,"version");
                    notify(L"下载完成，当前服务仍在运行");
                } else {update=nullptr;updateMessage=L"下载未确认，请重新检查";}
            } else {
                update = value;
                W version = L"v" + text(value,"version");
                updateMessage = !yes(value,"available") ? L"暂无更新 · 当前 v" + text(snap,"appVersion") :
                    yes(value,"downloaded") ? L"已校验  "+version : L"发现新版本 " + version;
            }
        } else if (id == Admin || id == Release || id==Folder) {
            if (!err.empty()) notify(err,true);
        } else {
            // A snapshot requested before a mutation may arrive after its reply.
            discardPoll = poll.active();
            nextPoll = 0;
            if (!err.empty()) {
                // A failed switch can still have invalidated the last public URL.
                if (id == Public || id == Reconnect || id == Master) snap["publicMcpUrl"] = "";
                notify(err,true);
            } else {
                accept(std::move(value));
                auto issue = error(id == Public || id == Reconnect || id == Method);
                if (id == Rotate || id == EditKey) notify(L"密码已更新，请重新配置客户端");
                else if (id == EditName) notify(L"已保存，客户端重连后生效");
                else if (!issue.empty() && id != AutoStart) notify(issue,true);
                else if (id == AutoStart) notify(yes(prefs(),"autoStart") ? L"已开启开机启动" : L"已关闭开机启动");
                else if (id == Master) notify(enabled() ? L"已恢复 MCP 服务" : L"已暂停 MCP 服务");
                else if (id == Method) notify(L"已保存穿透方式");
            }
        }
        redraw();
    }
    if (!poll.active() && !action.active() && !displayPoll.active()) KillTimer(hwnd,workTimer);
}

bool Panel::confirm(const W& title, const W& body, bool question) {
    modal = true;
    conceal();
    UINT style = question ? MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING : MB_OK | MB_ICONINFORMATION;
    int answer = MessageBoxW(hwnd,body.c_str(),title.c_str(),style);
    modal = false;
    return answer == IDYES && IsWindow(hwnd);
}

W menuLabel(W value) {
    // Adapter and instance names are data, not menu mnemonics or shortcuts.
    for (size_t i = 0; i < value.size(); ++i) {
        if (value[i] == L'&') value.insert(i++,1,L'&');
        else if (value[i] < L' ') value[i] = L' ';
    }
    return value;
}

int Panel::choose(Id anchor, const std::vector<W>& labels, int checked) {
    const auto h = find(anchor);
    if (!h || labels.empty()) return -1;
    POINT p{LONG(h->box.x*scale), LONG((h->box.y+h->box.h)*scale)};
    ClientToScreen(hwnd,&p);
    HMENU menu = CreatePopupMenu();
    if (!menu) return -1;
    for (int i = 0; i < (int)labels.size(); ++i)
        AppendMenuW(menu,MF_STRING | (checked == i ? MF_CHECKED : 0),i+1,menuLabel(labels[i]).c_str());
    modal = true;
    int result = TrackPopupMenuEx(menu,TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON,p.x,p.y,hwnd,nullptr);
    modal = false;
    DestroyMenu(menu);
    hot = None;
    redraw();
    return result - 1;
}

void Panel::copy(const W& value, const W& label) {
    if (clipboard(hwnd,value)) notify(L"已复制" + label);
    else notify(L"复制失败，请稍后重试。",true);
}

void Panel::copyEndpoint(Id id, bool pub) {
    bool local = id == LocalHttp;
    auto url = local ? str(snap,"localUrl") : str(endpoint(pub),"url");
    if (!ready() || networkBusy(!local && pub) || url.empty()) return;
    W name = local ? L"本机" : pub ? L"公网" : L"局域网";
    if (id == Json || local) {
        J server = {{"type","http"}, {"url",url}, {"headers",{{"Authorization","Bearer " + str(prefs(),"accessKey")}}}};
        J config = {{"mcpServers", {{"pc-mcp",std::move(server)}}}};
        copy(wide(config.dump(2)),name + L" HTTP 配置（含密码）");
    } else if (id != Plain && direct(pub)) copy(text(endpoint(pub),"directUrl"),name + L"直连地址（含密码）");
    else copy(wide(url),name + L"纯地址（不含密码）");
}

void Panel::command(Id id) {
    if (modal) return;
    switch (id) {
    case OpenPanel: if (visible()) hide(); else show(); break;
    case Hide: hide(); break;
    case Quit: if (pending != Install) DestroyWindow(hwnd); return;
    case Settings: case Back:
        conceal();
        settingsPage = id == Settings && !settingsPage;
        hot = focus = None;
        if (settingsPage) refresh(true);
        break;
    case Pin: pinned = !pinned; break;
    case Master: if (ready()) submit(id,{{"action","toggle_enabled"},{"enabled",!enabled()}}); break;
    case AutoStart: if (ready()) save(id,{{"autoStart",!yes(prefs(),"autoStart")}}); break;
    case LanTab: case PublicTab:
        chosenTab = true;
        publicTab = id == PublicTab;
        conceal();
        break;
    case EditName: case EditKey: {
        if (!ready() || busy()) break;
        conceal();
        SettingsDialog dialog{id == EditKey,text(prefs(),"instanceName"),text(prefs(),"description"),text(prefs(),"customInstructions")};
        modal = true;
        const bool accepted = dialog.edit(hwnd);
        modal = false;
        if (accepted && !dialog.changes.empty()) save(id,std::move(dialog.changes));
        break;
    }
    case Reveal:
        reveal = !reveal;
        if (reveal) SetTimer(hwnd,maskTimer,30000,nullptr); else conceal();
        break;
    case Rotate:
        if (confirm(L"更换连接密码",L"重新生成密码后，现有直连地址和使用旧密码的配置将失效。\n\n确定继续吗？"))
            submit(id,{{"action","regenerate_key"}});
        break;
    case CopyKey: if (ready() && pending != Rotate && pending != EditKey) copy(text(prefs(),"accessKey"),L"连接密码"); break;
    case Address: case Direct: case Plain: case Json: case LocalHttp: copyEndpoint(id,publicTab); break;
    case CopyLan: case CopyPublic: copyEndpoint(Address,id == CopyPublic); break;
    case LocalStdio: copy(text(snap,"genericJsonSnippet"),L"本机 stdio 配置"); break;
    case Adapter: {
        auto list = adapters(allAdapters);
        std::vector<W> items;
        int checked = -1;
        for (const auto& a : list) {
            if (a == selected) checked = (int)items.size();
            items.push_back(adapterLabel(a));
        }
        int i = choose(id,items,checked);
        if (i >= 0 && i < (int)list.size()) selected = list[i];
        break;
    }
    case AllAdapters: allAdapters = !allAdapters; selected = nullptr; break;
    case Lan: {
        if (!ready() || !enabled()) break;
        auto nic = adapter();
        if (!lanOn() && (!nic.is_object() || !running() || customBind())) {
            publicTab = settingsPage = false;
            show();
            notify(L"请先在面板选择可信网卡。",true);
        } else save(id,{{"lanBinding",lanOn() ? J(nullptr) : nic}});
        break;
    }
    case Method: {
        std::vector<W> items;
        int checked = -1;
        for (const auto& m : modes) {
            if (&m == &mode()) checked = (int)items.size();
            items.emplace_back(m.label);
        }
        int i = choose(id,items,checked);
        if (i >= 0 && i < (int)items.size() && i != checked && !publicOn()) save(id,{{"preferredTunnelMode",modes[i].id}});
        break;
    }
    case Public: {
        if (!ready() || !enabled() || (!publicOn() && !running())) break;
        const std::string method = mode().id;
        bool needSetup = method == "named" ? str(prefs(),"publicUrl").empty() ||
            (str(prefs(),"tunnelName").empty() && str(prefs(),"tunnelToken").empty()) :
            method == "ngrok" ? str(prefs(),"ngrokAuthToken").empty() : method == "custom" && str(prefs(),"customPublicUrl").empty();
        if (!publicOn() && needSetup) {
            if (!visible()) { publicTab = true; settingsPage = false; show(); }
            if (confirm(L"配置公网访问",L"当前穿透方式需要先配置域名或凭据。\n\n是否打开本机管理面板？")) command(Admin);
        } else save(id,{{"tunnelMode",publicOn() ? "none" : method},{"preferredTunnelMode",method}});
        break;
    }
    case Reconnect: submit(id,{{"action","tunnel_reconnect"}}); break;
    case Admin: conceal(); submit(id,{{"action","open_admin"}}); break;
    case Guide:
        confirm(L"公网接入说明",L"临时穿透：自动获取临时地址，重连后可能改变。\nCloudflare：可绑定自有域名或使用已有隧道。\nngrok：需要 Authtoken，可选静态域名。\nTailscale：需登录并允许 Funnel。\n自定义反代：只指向专用回环端口，不能指向主端口。\n\n在“配置”中设置凭据。直连地址包含密码，JSON 使用 Bearer 请求头，纯地址需另行认证。",false);
        break;
    case Notice: if (toastError && !toast.empty()) confirm(L"PC-MCP",toast,false); break;
    case Details: {
        const auto h = find(id);
        auto message = settingsPage && h ? h->help : error(publicTab);
        if (message.empty()) message = hint();
        confirm(L"PC-MCP",message,false);
        break;
    }
    case Release:
        // Only open this fixed project URL; never shell-execute a server-provided string.
        action.result = std::async(std::launch::async, []() -> J {
            HRESULT hr = CoInitializeEx(nullptr,COINIT_APARTMENTTHREADED);
            auto rc = ShellExecuteW(nullptr,L"open",L"https://github.com/MrCKR/pc-mcp/releases/latest",nullptr,nullptr,SW_SHOWNORMAL);
            if (SUCCEEDED(hr)) CoUninitialize();
            if ((INT_PTR)rc <= 32) return {{"error","无法打开发布页。"}};
            return J::object();
        });
        pending = Release;
        SetTimer(hwnd,workTimer,75,nullptr);
        break;
    case Check:
        update = nullptr;
        updateMessage = L"正在检查稳定版…";
        submit(id,{{"action","check_update"}});
        break;
    case Download:
        if (yes(update,"available") && yes(update,"canInstall") && !yes(update,"downloaded")) {
            submit(id,{{"action","download_update"},{"version",str(update,"version")}});
        }
        break;
    case Folder:
        if(yes(update,"downloaded")) submit(id,{{"action","open_update_folder"}});
        break;
    case Install:
        if (yes(update,"downloaded") && yes(update,"available") && yes(update,"canInstall") && confirm(L"PC-MCP 软件更新",
            L"安装已下载的 v" + text(update,"version") + L" 并重启？\n\n将再次核验文件。新版启动成功后会清理本次临时备份和下载缓存。连接会中断，临时公网地址可能改变。")) {
            updateMessage = L"正在准备更新…";
            submit(id,{{"action","install_update"},{"version",str(update,"version")}});
        }
        break;
    case CloseDisplay: case RemoveDisplay: case Driver: {
        if (!settingsPage || busy() || displayPoll.active() || !visible() || GetForegroundWindow() != hwnd) break;
        if (id==CloseDisplay) {
            if(yes(display,"canCloseMonitor")) submit(id,{{"action","display_close"}});
        } else if (id==RemoveDisplay) {
            if(yes(display,"canRemoveDevice") && confirm(L"卸载虚拟显示器",L"仅移除 PC-MCP 创建的虚拟设备，保留驱动包。若这是唯一输出，桌面可能失去画面。确认卸载？")) submit(id,{{"action","display_remove"}});
        } else if (yes(display,"canInstallDevice") && confirm(L"安装虚拟显示器",
            L"使用 Amyuni Technologies 的 USBMMIDD v2 安装虚拟显示驱动与设备，默认 1920 × 1080。安装后默认不开启，仅在无其他显示器且 AI 需要操作桌面时自动开启，空闲 10 分钟或接入其他显示器后自动关闭。\n\n"
            L"免费版许可说明：可能弹出不受厂商控制的第三方广告页面。安装不自动重启，不修改登录方式。\n\n是否继续？")) {
            submit(id,{{"action","display_install"}});
        }
        break;
    }
    default: break;
    }
    redraw();
}

void Panel::key(WPARAM vk) {
    if (modal) return;
    if (vk == VK_ESCAPE) {
        if (reveal) conceal();
        else command(settingsPage ? Back : Hide);
    } else if (vk == VK_F5) refresh(true);
    else if (vk == VK_TAB) {
        std::vector<Id> order;
        for (auto& h : hits) if (h.enabled) order.push_back(h.id);
        if (order.empty()) return;
        auto it = std::find(order.begin(),order.end(),focus);
        if (GetKeyState(VK_SHIFT) < 0) focus = it == order.begin() ? order.back() : *std::prev(it);
        else focus = it == order.end() || ++it == order.end() ? order.front() : *it;
        hot = None;
        redraw();
    } else if (vk == VK_RETURN || vk == VK_SPACE) {
        if (auto h = find(focus); h && h->enabled) command(h->id);
    } else if (!settingsPage && (vk == VK_LEFT || vk == VK_RIGHT || vk == VK_HOME || vk == VK_END)) {
        focus = vk == VK_HOME ? LanTab : vk == VK_END ? PublicTab : publicTab ? LanTab : PublicTab;
        command(focus);
    }
}

void Panel::tray(bool add) {
    if (!add && !inTray) return;
    W caption = L"PC-MCP";
    if (ready()) caption += L" · " + text(prefs(),"instanceName");
    caption += L"  (" + status() + L")";
    if (!add && caption == tooltip) return;
    NOTIFYICONDATAW n{};
    n.cbSize = sizeof(n);
    n.hWnd = hwnd;
    n.uID = 1;
    n.uFlags = NIF_ICON | NIF_TIP | NIF_MESSAGE | NIF_SHOWTIP;
    n.uCallbackMessage = trayEvent;
    n.hIcon = icon;
    wcsncpy_s(n.szTip,caption.c_str(),_TRUNCATE);
    inTray = Shell_NotifyIconW(add ? NIM_ADD : NIM_MODIFY,&n) != FALSE;
    if (add && !inTray) inTray = Shell_NotifyIconW(NIM_MODIFY,&n) != FALSE;
    if (!inTray) return;
    tooltip = caption;
    if (add) {
        n.uVersion = NOTIFYICON_VERSION_4;
        trayV4 = Shell_NotifyIconW(NIM_SETVERSION,&n) != FALSE;
    }
}

void Panel::show() {
    if (modal) return;
    if (!visible()) {
        NOTIFYICONIDENTIFIER ni{};
        ni.cbSize = sizeof(ni);
        ni.hWnd = hwnd;
        ni.uID = 1;
        RECT r{};
        bool found = SUCCEEDED(Shell_NotifyIconGetRect(&ni,&r)) && !IsRectEmpty(&r);
        POINT anchor{(r.left+r.right)/2,(r.top+r.bottom)/2};
        if (!found) GetCursorPos(&anchor);
        MONITORINFO monitor{sizeof(MONITORINFO)};
        GetMonitorInfoW(MonitorFromPoint(anchor,MONITOR_DEFAULTTONEAREST),&monitor);
        auto work = monitor.rcWork;
        // Position the hidden HWND on the destination monitor first so Windows
        // reports the correct DPI even when Explorer is on a secondary screen.
        positioning = true;
        SetWindowPos(hwnd,nullptr,work.left,work.top,0,0,SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOSIZE);
        int dpi = (int)GetDpiForWindow(hwnd);
        int pad = MulDiv(9,dpi,96);
        int maxW = work.right-work.left-2*pad, maxH = work.bottom-work.top-2*pad;
        int w = std::min({MulDiv(width,dpi,96),maxW,MulDiv(maxH,width,height)});
        int h = MulDiv(w,height,width);
        int x = found ? anchor.x-w/2 : work.right-w-pad;
        x = std::max<int>(work.left+pad,std::min<int>(x,work.right-w-pad));
        bool top = found && anchor.y < (work.top+work.bottom)/2;
        int y = top ? work.top+pad : work.bottom-h-pad;
        SetWindowPos(hwnd,HWND_TOPMOST,x,y,w,h,SWP_SHOWWINDOW);
        positioning = false;
    }
    SetForegroundWindow(hwnd);
    refresh(true);
    redraw();
}

void Panel::trayMenu() {
    HMENU menu = CreatePopupMenu();
    if (!menu) return;
    auto item = [&](Id id, const W& title, bool active = true, bool check = false) {
        AppendMenuW(menu,MF_STRING | (active ? 0 : MF_GRAYED) | (check ? MF_CHECKED : 0),id,menuLabel(title).c_str());
    };
    auto separator = [&] { AppendMenuW(menu,MF_SEPARATOR,0,nullptr); };
    item(None,tooltip,false);
    separator();
    item(OpenPanel,visible() ? L"隐藏面板" : L"打开配置面板");
    SetMenuDefaultItem(menu,OpenPanel,FALSE);
    item(Admin,L"本机管理面板…",!busy());
    for (bool pub : {false,true}) {
        if (live(pub)) {
            W title = pub ? L"复制公网" : L"复制局域网";
            item(pub ? CopyPublic : CopyLan,title + (direct(pub) ? L"直连地址（含密码）" : L"纯地址"),!networkBusy(pub));
        }
    }
    item(CopyKey,L"复制连接密码",ready() && pending != Rotate && pending != EditKey);
    separator();
    bool active = ready() && !busy();
    item(Master,enabled() ? L"暂停 MCP 服务" : L"恢复 MCP 服务",active);
    W local = L"局域网直连";
    auto nic = adapter();
    if (nic.is_object()) local += L" · " + text(nic,"address");
    else local += L"…";
    item(Lan,local,active && enabled() && (lanOn() || (running() && !customBind())),lanOn());
    item(Public,W(L"公网穿透 · ") + mode().label,active && enabled() && (publicOn() || running()),publicOn());
    item(AutoStart,L"开机自动启动",active,yes(prefs(),"autoStart"));
    separator();
    item(Quit,L"彻底退出 PC-MCP",pending != Install);
    POINT pos{};
    GetCursorPos(&pos);
    modal = true;
    SetForegroundWindow(hwnd);
    auto result = TrackPopupMenuEx(menu, TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON,pos.x,pos.y,hwnd,nullptr);
    PostMessageW(hwnd,WM_NULL,0,0);
    modal = false;
    DestroyMenu(menu);
    if (result) command(static_cast<Id>(result));
}

LRESULT Panel::message(UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == taskbarCreated && msg) { tray(true); return 0; }
    switch (msg) {
    case showEvent: show(); return 0;
    case trayEvent:
        if (modal) return 0;
        // Explorer v4 can deliver both mouse-up and the semantic activation.
        if (trayV4 && (LOWORD(lp) == WM_LBUTTONUP || LOWORD(lp) == WM_RBUTTONUP)) return 0;
        switch (LOWORD(lp)) {
        case NIN_SELECT: case WM_LBUTTONUP:
            if (visible()) hide();
            else if (GetTickCount64() - blurred > 220) show();
            break;
        case NIN_KEYSELECT: case NIN_BALLOONUSERCLICK: case WM_LBUTTONDBLCLK: show(); break;
        case WM_CONTEXTMENU: case WM_RBUTTONUP: trayMenu(); break;
        }
        return 0;
    case WM_TIMER:
        if (wp == pollTimer && !modal && !busy() && pcmcp_restart_pending()) {
            DestroyWindow(hwnd);
            return 0;
        }
        if (wp == workTimer) complete();
        else if (wp == pollTimer && !modal) {
            if (!inTray) tray(true);
            refresh(false);
        } else if (wp == maskTimer) conceal();
        else if (wp == toastTimer && !modal) { KillTimer(hwnd,toastTimer); toast.clear(); redraw(); }
        return 0;
    case WM_ERASEBKGND: return 1;
    case WM_PAINT: {
        PAINTSTRUCT ps{};
        BeginPaint(hwnd,&ps);
        draw();
        EndPaint(hwnd,&ps);
        return 0;
    }
    case WM_SIZE:
        if (target) resetTarget();
        redraw();
        return 0;
    case WM_DPICHANGED:
        if (!positioning) {
            const RECT& r = *reinterpret_cast<RECT*>(lp);
            SetWindowPos(hwnd,nullptr,r.left,r.top,r.right-r.left,r.bottom-r.top,SWP_NOZORDER | SWP_NOACTIVATE);
        }
        return 0;
    case WM_NCHITTEST: {
        POINT p{GET_X_LPARAM(lp),GET_Y_LPARAM(lp)};
        ScreenToClient(hwnd,&p);
        return p.y < 44*scale && p.x < 246*scale ? HTCAPTION : HTCLIENT;
    }
    case WM_SETCURSOR:
        if (LOWORD(lp) == HTCLIENT) {
            POINT p{};
            GetCursorPos(&p);
            ScreenToClient(hwnd,&p);
            auto h = find(hit(MAKELPARAM(p.x,p.y)));
            SetCursor(LoadCursorW(nullptr,h && h->enabled ? IDC_HAND : IDC_ARROW));
            return TRUE;
        }
        break;
    case WM_MOUSEMOVE: {
        TRACKMOUSEEVENT track{sizeof(TRACKMOUSEEVENT),TME_LEAVE,hwnd,0};
        TrackMouseEvent(&track);
        auto id = hit(lp);
        if (hot != id) { hot = id; redraw(); }
        return 0;
    }
    case WM_MOUSELEAVE: hot = None; redraw(); return 0;
    case WM_LBUTTONDOWN:
        focus = None;
        if (auto h = find(hit(lp)); h && h->enabled) { down = h->id; SetCapture(hwnd); }
        redraw();
        return 0;
    case WM_LBUTTONUP: {
        auto id = down;
        down = None;
        if (GetCapture() == hwnd) ReleaseCapture();
        if (auto h = find(id); h && h->enabled && hit(lp) == id) command(id);
        return 0;
    }
    case WM_CAPTURECHANGED: down = None; redraw(); return 0;
    case WM_KEYDOWN:
        if (!(lp & (1LL << 30)) || wp == VK_TAB) key(wp);
        return 0;
    case WM_ACTIVATE:
        if (LOWORD(wp) == WA_INACTIVE) {
            conceal();
            if (visible() && inTray && !pinned && !modal && !positioning && pending != Install && pending != Driver && pending != CloseDisplay && pending != RemoveDisplay) {
                blurred = GetTickCount64();
                hide();
            }
        }
        break;
    case WM_CLOSE: hide(); return 0;
    case WM_ENDSESSION: if (wp) DestroyWindow(hwnd); return 0;
    case WM_DESTROY: {
        NOTIFYICONDATAW n{};
        n.cbSize = sizeof(n);
        n.hWnd = hwnd;
        n.uID = 1;
        Shell_NotifyIconW(NIM_DELETE,&n);
        inTray = false;
        PostQuitMessage(0);
        return 0;
    }
    }
    return DefWindowProcW(hwnd,msg,wp,lp);
}

LRESULT CALLBACK Panel::procedure(HWND w, UINT msg, WPARAM wp, LPARAM lp) {
    auto self = reinterpret_cast<Panel*>(GetWindowLongPtrW(w,GWLP_USERDATA));
    if (msg == WM_NCCREATE) {
        self = static_cast<Panel*>(reinterpret_cast<CREATESTRUCTW*>(lp)->lpCreateParams);
        self->hwnd = w;
        SetWindowLongPtrW(w,GWLP_USERDATA,reinterpret_cast<LONG_PTR>(self));
    }
    if (!self) return DefWindowProcW(w,msg,wp,lp);
    try { return self->message(msg,wp,lp); }
    catch (...) {
        self->modal = false;
        if (!self->action.active()) self->pending = None;
        self->notify(L"操作未完成，请稍后重试。",true);
        return 0;
    }
}

int Panel::run() {
    if (FAILED(D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED,factory.GetAddressOf())) ||
        FAILED(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED,__uuidof(IDWriteFactory),
            reinterpret_cast<IUnknown**>(writer.GetAddressOf())))) return 1;
    int argc = 0;
    auto argv = CommandLineToArgvW(GetCommandLineW(),&argc);
    bool hidden = false;
    for (int i = 1; argv && i < argc; ++i)
        if (!_wcsicmp(argv[i],L"--hidden") || !_wcsicmp(argv[i],L"--background")) hidden = true;
    if (argv) LocalFree(argv);
    HINSTANCE module = GetModuleHandleW(nullptr);
    icon = LoadIconW(module,MAKEINTRESOURCEW(1));
    if (!icon) icon = LoadIconW(nullptr,IDI_APPLICATION);
    taskbarCreated = RegisterWindowMessageW(L"TaskbarCreated");
    WNDCLASSW wc{};
    wc.lpfnWndProc = procedure;
    wc.hInstance = module;
    wc.hIcon = icon;
    wc.hCursor = LoadCursorW(nullptr,IDC_ARROW);
    wc.lpszClassName = windowClass;
    if (!RegisterClassW(&wc)) return 1;
    if (!CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST,windowClass,L"PC-MCP",WS_POPUP,
            0,0,width,height,nullptr,nullptr,module,this)) {
        UnregisterClassW(windowClass,module);
        return 1;
    }
    tray(true);
    if (!SetTimer(hwnd,pollTimer,1000,nullptr) || !pcmcp_tray_ready()) {
        DestroyWindow(hwnd);
        UnregisterClassW(windowClass,module);
        return 1;
    }
    if (!hidden) show(); else refresh(true);
    MSG msg{};
    int result;
    while ((result = GetMessageW(&msg,nullptr,0,0)) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }
    if (IsWindow(hwnd)) DestroyWindow(hwnd);
    UnregisterClassW(windowClass,module);
    return result == -1 ? 1 : (int)msg.wParam;
}
} // namespace

extern "C" int pcmcp_tray() {
    auto previousDpi = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    auto com = CoInitializeEx(nullptr,COINIT_APARTMENTTHREADED);
    int result = 1;
    try {
        // Destroy the panel (including outstanding FFI futures) before returning
        // control to Rust. The UI does not send an extra service-shutdown action.
        Panel panel;
        result = panel.run();
    } catch (...) {}
    if (SUCCEEDED(com)) CoUninitialize();
    if (previousDpi) SetThreadDpiAwarenessContext(previousDpi);
    return result;
}
