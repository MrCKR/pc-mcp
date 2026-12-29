// One request at a time. No desktop switching, privilege changes or persistent hooks.
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#include <windows.h>
#include "capture_route.h"
#include "pipe_output.h"
#include <dwmapi.h>
#include <shellapi.h>
#include <uiautomation.h>
#include <wincodec.h>
#include <wincrypt.h>
#include <wtsapi32.h>
#include <wrl/client.h>
#include <nlohmann/json.hpp>
#include <algorithm>
#include <climits>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cwchar>
#include <iterator>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "wtsapi32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "oleaut32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "windowscodecs.lib")
#pragma comment(lib, "crypt32.lib")

namespace {
using Json = nlohmann::json;
using Microsoft::WRL::ComPtr;
using std::runtime_error;
using std::string;
using std::wstring;
constexpr size_t maxBytes = 64u * 1024 * 1024;
constexpr int64_t maxPixels = 64ll * 1024 * 1024;

void require(bool ok, const char* message) {
    if (!ok) throw runtime_error(message);
}

[[noreturn]] void winError(const char* operation, DWORD code = GetLastError()) {
    throw runtime_error(string(operation) + " failed (Win32=" + std::to_string(code) + ")");
}

void checked(HRESULT status, const char* operation) {
    if (FAILED(status)) {
        char code[16];
        std::snprintf(code, sizeof(code), "0x%08X", static_cast<unsigned>(status));
        throw runtime_error(string(operation) + " failed (HRESULT=" + code + ")");
    }
}

struct ComScope {
    explicit ComScope(DWORD mode) { checked(CoInitializeEx(nullptr, mode), "CoInitializeEx"); }
    ComScope(const ComScope&) = delete;
    ComScope& operator=(const ComScope&) = delete;
    ~ComScope() { CoUninitialize(); }
};

// The serial worker opts in on its own thread. Release the client before
// uninitializing the MTA; never keep a walker, cache request or element here.
struct AutomationClient {
    ComScope com{COINIT_MULTITHREADED};
    ComPtr<IUIAutomation2> client;
    AutomationClient() {
        checked(CoCreateInstance(__uuidof(CUIAutomation8), nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&client)), "UIAutomation");
        client->put_ConnectionTimeout(1500);
        client->put_TransactionTimeout(1500);
    }
};
thread_local bool cacheEnabled = false;
thread_local std::optional<AutomationClient> cachedClient;

string utf8(std::wstring_view value) {
    if (value.empty()) return {};
    require(value.size() <= INT_MAX, "Text too long");
    const int n = static_cast<int>(value.size());
    const int length = WideCharToMultiByte(CP_UTF8, 0, value.data(), n, nullptr, 0, nullptr, nullptr);
    if (!length) winError("WideCharToMultiByte");
    string result(length, '\0');
    if (!WideCharToMultiByte(CP_UTF8, 0, value.data(), n, result.data(), length, nullptr, nullptr))
        winError("WideCharToMultiByte");
    return result;
}

wstring wide(const string& value) {
    if (value.empty()) return {};
    require(value.size() <= INT_MAX && value.find('\0') == string::npos, "Invalid text length or embedded NUL");
    const int n = static_cast<int>(value.size());
    const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), n, nullptr, 0);
    if (!length) winError("MultiByteToWideChar");
    wstring result(length, L'\0');
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), n, result.data(), length))
        winError("MultiByteToWideChar");
    return result;
}

wstring trim(const wstring& value) {
    const auto start = value.find_first_not_of(L" \t\r\n\v\f");
    if (start == wstring::npos) return {};
    return value.substr(start, value.find_last_not_of(L" \t\r\n\v\f") - start + 1);
}

bool has(const Json& args, const char* key) {
    auto it = args.find(key);
    return it != args.end() && !it->is_null();
}

int64_t integer(const Json& args, const char* key, int64_t low = INT_MIN, int64_t high = INT_MAX) {
    if (has(args, key)) {
        const auto& item = args.at(key);
        if (item.is_number_integer() && (!item.is_number_unsigned() || item.get<uint64_t>() <= INT64_MAX)) {
            auto n = item.get<int64_t>();
            if (n >= low && n <= high) return n;
        }
    }
    throw runtime_error(string("Invalid or missing integer: ") + key);
}

int number(const Json& args, const char* key, int fallback) {
    return has(args, key) ? static_cast<int>(integer(args, key)) : fallback;
}

bool isDefaultDesktop(HDESK desktop) {
    wchar_t name[128]{};
    DWORD bytes = 0;
    return desktop && GetUserObjectInformationW(desktop, UOI_NAME, name, sizeof(name), &bytes)
        && !_wcsicmp(name, L"Default");
}

DWORD requireDesktop() {
    DWORD id = 0, size = 0;
    require(ProcessIdToSessionId(GetCurrentProcessId(), &id) && id, "NO_INTERACTIVE_SESSION");
    LPWSTR raw = nullptr;
    require(WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, id, WTSSessionInfoEx, &raw, &size) != FALSE,
        "SESSION_STATE_UNKNOWN");
    auto info = reinterpret_cast<const WTSINFOEXW*>(raw);
    const bool valid = info && size >= sizeof(*info) && info->Level == 1;
    const auto state = valid ? info->Data.WTSInfoExLevel1.SessionState : WTSDown;
    const auto flags = valid ? info->Data.WTSInfoExLevel1.SessionFlags : -1;
    WTSFreeMemory(raw);
    require(valid, "SESSION_STATE_UNKNOWN");
    require(state == WTSActive, "SESSION_DISCONNECTED");
    require(flags != WTS_SESSIONSTATE_LOCK, "SESSION_LOCKED");
    require(flags == WTS_SESSIONSTATE_UNLOCK, "SESSION_STATE_UNKNOWN");
    HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    const bool available = isDefaultDesktop(input);
    if (input) CloseDesktop(input);
    require(available && isDefaultDesktop(GetThreadDesktop(GetCurrentThreadId())), "DESKTOP_UNAVAILABLE");
    return id;
}

bool visible(HWND window) {
    DWORD cloaked = 0;
    return IsWindowVisible(window) && (FAILED(DwmGetWindowAttribute(window, DWMWA_CLOAKED,
        &cloaked, sizeof(cloaked))) || !cloaked);
}

wstring windowTitle(HWND window) {
    const int length = GetWindowTextLengthW(window);
    if (length <= 0) return {};
    wstring title(static_cast<size_t>(length) + 1, L'\0');
    title.resize(GetWindowTextW(window, title.data(), length + 1));
    return trim(title);
}

wstring processName(DWORD pid) {
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!process) return {};
    wchar_t path[32768];
    DWORD size = static_cast<DWORD>(std::size(path));
    const BOOL ok = QueryFullProcessImageNameW(process, 0, path, &size);
    CloseHandle(process);
    if (!ok) return {};
    wstring name(path, size);
    name.erase(0, name.find_last_of(L"\\/") + 1);
    if (name.size() >= 4 && !_wcsicmp(name.c_str() + name.size() - 4, L".exe")) name.resize(name.size() - 4);
    return name;
}

// Enumerate the worker's own desktop even for an explicit HWND. Never accept a
// broadcast handle, child window, or arbitrary desktop supplied by the caller.
BOOL CALLBACK collectWindow(HWND window, LPARAM data) {
    auto& handles = *reinterpret_cast<std::vector<HWND>*>(data);
    try { handles.push_back(window); } catch (...) { SetLastError(ERROR_OUTOFMEMORY); return FALSE; }
    return TRUE;
}

bool contains(const wstring& text, const wstring& part) {
    return !text.empty() && FindStringOrdinal(FIND_FROMSTART, text.c_str(), -1, part.c_str(), -1, TRUE) >= 0;
}

uintptr_t handleValue(HWND window) { return reinterpret_cast<uintptr_t>(window); }

Json windows(const Json& args, HWND* selected = nullptr) {
    std::vector<HWND> handles;
    if (!EnumWindows(collectWindow, reinterpret_cast<LPARAM>(&handles))) winError("EnumWindows");
    const HWND foreground = GetForegroundWindow();
    HWND wanted = nullptr;
    wstring needle;
    if (selected) {
        if (has(args, "hwnd")) {
            wanted = reinterpret_cast<HWND>(static_cast<uintptr_t>(integer(args, "hwnd", 1, UINT32_MAX)));
        } else if (has(args, "window_title") || has(args, "title")) {
            needle = wide(args.at(has(args, "window_title") ? "window_title" : "title").get<string>());
            require(!trim(needle).empty(), "Invalid window title");
        } else {
            wanted = foreground;
            require(wanted != nullptr, "No active foreground window.");
        }
    }
    Json items = Json::array();
    for (auto window : handles) {
        if ((wanted && window != wanted) || !visible(window)) continue;
        if (wanted) { *selected = window; return {}; }
        const auto title = windowTitle(window);
        if (title.empty()) continue;
        RECT rect{};
        const bool minimized = IsIconic(window) != FALSE;
        if ((!GetWindowRect(window, &rect) || IsRectEmpty(&rect)) && !minimized) continue;
        DWORD pid = 0;
        if (!GetWindowThreadProcessId(window, &pid)) continue;
        const auto name = processName(pid);
        if (selected) {
            if (!contains(title, needle) && !contains(name, needle)) continue;
            *selected = window;
            return {};
        }
        items.push_back({{"hwnd", handleValue(window)}, {"pid", pid}, {"process_name", utf8(name)},
            {"title", utf8(title)}, {"is_foreground", window == foreground}, {"is_minimized", minimized},
            {"is_maximized", IsZoomed(window) != FALSE}, {"bounds", {{"x", rect.left}, {"y", rect.top},
            {"width", rect.right - rect.left}, {"height", rect.bottom - rect.top}}}});
    }
    if (selected) throw runtime_error(wanted ? "WINDOW_NOT_VISIBLE" : "No visible window matching: " + utf8(needle));
    return {{"windows", std::move(items)}};
}

HWND targetWindow(const Json& args) {
    HWND window = nullptr;
    windows(args, &window);
    return window;
}

BOOL CALLBACK collectScreen(HMONITOR, HDC, LPRECT bounds, LPARAM data) {
    auto& screens = *reinterpret_cast<std::vector<RECT>*>(data);
    try { screens.push_back(*bounds); } catch (...) { SetLastError(ERROR_OUTOFMEMORY); return FALSE; }
    return TRUE;
}

Json captureTarget(const Json& args) {
    const bool region = has(args, "region");
    const bool display = has(args, "display_index");
    const bool byWindow = has(args, "hwnd") || has(args, "window_title") || has(args, "title");
    require(region + display + has(args, "hwnd") + has(args, "window_title") + has(args, "title") <= 1,
        "Choose only one screenshot target: region, display_index, hwnd or window_title.");
    if (args.contains("max_width")) integer(args, "max_width", 0);
    std::vector<RECT> screens;
    // PrintWindow targets a window, not a display. No screen is substituted if
    // the requested window cannot be captured.
    if (!byWindow && (!EnumDisplayMonitors(nullptr, nullptr, collectScreen, reinterpret_cast<LPARAM>(&screens)) || screens.empty()))
        throw runtime_error("NO_DISPLAY");
    const auto layout=defaultDesktopOutput();
    const bool preferVirtual=!region && !display && !byWindow && !IsRectEmpty(&layout.preferred);
    int64_t x, y, width, height;
    HWND window = nullptr;
    if (region) {
        const auto& area = args.at("region");
        x = integer(area, "x"); y = integer(area, "y");
        width = integer(area, "width"); height = integer(area, "height");
    } else if (byWindow || display) {
        RECT r{};
        if (byWindow) {
            window = targetWindow(args);
            require(visible(window) && GetWindowRect(window, &r), "WINDOW_NOT_VISIBLE");
            require(!IsIconic(window) && r.left > -30000 && r.top > -30000,
                "WINDOW_MINIMIZED: capture will not restore the window.");
        } else {
            const auto index = integer(args, "display_index", 0);
            if (static_cast<size_t>(index) >= screens.size())
                throw runtime_error("Display index " + std::to_string(index) + " out of range (0.." +
                    std::to_string(screens.size() - 1) + ")");
            r = screens[static_cast<size_t>(index)];
        }
        x = r.left; y = r.top; width = r.right - x; height = r.bottom - y;
    } else if (preferVirtual) {
        const RECT& r=layout.preferred;
        x=r.left; y=r.top; width=r.right-x; height=r.bottom-y;
    } else {
        x = GetSystemMetrics(SM_XVIRTUALSCREEN); y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        width = GetSystemMetrics(SM_CXVIRTUALSCREEN); height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    }
    require(width > 0 && height > 0 && width <= 32767 && height <= 32767 && width * height <= maxPixels
        && x + width <= INT_MAX && y + height <= INT_MAX, "INVALID_CAPTURE_BOUNDS");
    CaptureOutput out;
    if (byWindow) {
        DWORD pid=0;
        require(GetWindowThreadProcessId(window,&pid)!=0 && pid!=0,"WINDOW_NOT_VISIBLE");
        out={"window",std::to_string(pid)};
    } else {
        out=captureOutput({static_cast<LONG>(x),static_cast<LONG>(y),static_cast<LONG>(x+width),static_cast<LONG>(y+height)});
        require(!out.identity.empty(),"REGION_OUTSIDE_DESKTOP");
        require(!preferVirtual || out.route=="virtual","DISPLAY_CHANGED");
    }
    Json displays=Json::array();
    for(const auto& rect:screens){
        displays.push_back({{"index",displays.size()},{"x",rect.left},{"y",rect.top},
            {"width",rect.right-rect.left},{"height",rect.bottom-rect.top},
            {"primary",rect.left==0 && rect.top==0}});
    }
    return {{"x", x}, {"y", y}, {"width", width}, {"height", height}, {"hwnd", handleValue(window)},
        {"displays",std::move(displays)},
        {"region", region}, {"remote_session", remoteDesktopSession()}, {"screens", byWindow ? GetSystemMetrics(SM_CMONITORS) : static_cast<int>(screens.size())},
        {"route",out.route},{"identity",out.identity},
        {"layout",layout.identity},{"virtual_preferred",preferVirtual}};
}

// CRT argument rules: double runs of backslashes before a closing or literal quote.
wstring quoteArg(const wstring& value) {
    if (!value.empty() && value.find_first_of(L" \t\n\r\"") == wstring::npos) return value;
    wstring result = L"\"";
    size_t slashes = 0;
    for (auto ch : value) {
        if (ch == L'\\') { ++slashes; continue; }
        result.append(ch == L'"' ? slashes * 2 + 1 : slashes, L'\\');
        result += ch;
        slashes = 0;
    }
    result.append(slashes * 2, L'\\');
    return result + L'"';
}

Json launch(const Json& args) {
    const auto target = wide(args.value("target", ""));
    require(!trim(target).empty(), "target is required when action=\"launch\".");
    wstring params;
    if (has(args, "args")) {
        require(args.at("args").is_array(), "Expected an array of launch arguments");
        for (const auto& arg : args.at("args")) {
            if (!params.empty()) params += L' ';
            params += quoteArg(wide(arg.get<string>()));
        }
    }
    // A newly launched console program must not keep this worker's RPC pipes
    // open after the worker exits, or inject arbitrary text into its JSON reply.
    for (auto id : {STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE}) {
        HANDLE stream = GetStdHandle(id);
        if (stream && stream != INVALID_HANDLE_VALUE && GetFileType(stream) == FILE_TYPE_PIPE &&
            !SetHandleInformation(stream, HANDLE_FLAG_INHERIT, 0)) winError("Isolate launch handles");
    }
    ComScope com(COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
    SHELLEXECUTEINFOW info{};
    info.cbSize = sizeof(info);
    info.fMask = SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
    info.lpFile = target.c_str();
    info.lpParameters = params.empty() ? nullptr : params.c_str();
    info.nShow = SW_SHOWNORMAL;
    if (!ShellExecuteExW(&info)) winError("ShellExecuteEx");
    return {{"ok", true}, {"launched", utf8(target)}};
}

Json windowApp(const Json& args, const string& action) {
    if (action == "list") return windows(args);
    if (action == "launch") return launch(args);
    const HWND window = targetWindow(args);
    if (action == "close") {
        if (!PostMessageW(window, WM_CLOSE, 0, 0)) winError("WM_CLOSE");
    } else if (action == "focus") {
        if (IsIconic(window) && !ShowWindowAsync(window, SW_RESTORE)) winError("Restore window");
        for (int i = 0; i < 20 && IsIconic(window); ++i) Sleep(15);
        // Respect Windows' foreground lock rather than joining input queues.
        if (GetForegroundWindow() != window) SetForegroundWindow(window);
        for (int i = 0; i < 20 && GetForegroundWindow() != window; ++i) Sleep(15);
        require(GetForegroundWindow() == window && !IsIconic(window), "Windows did not grant foreground focus.");
    } else {
        int mode;
        if (action == "minimize") mode = SW_MINIMIZE;
        else if (action == "maximize") mode = SW_MAXIMIZE;
        else if (action == "restore") mode = SW_RESTORE;
        else throw runtime_error("Unknown window action: " + action);
        if (!ShowWindowAsync(window, mode)) winError("ShowWindowAsync");
    }
    return {{"hwnd", handleValue(window)}, {"action", action}};
}

struct UiString {
    BSTR value = nullptr;
    ~UiString() { SysFreeString(value); }
    string text(size_t limit = UINT_MAX) const {
        if (!value) return {};
        size_t n = std::min<size_t>(limit, SysStringLen(value));
        if (n && IS_HIGH_SURROGATE(value[n - 1])) --n;
        return utf8({value, n});
    }
};

const char* controlType(CONTROLTYPEID id) {
    // UIA control type IDs are sequential, starting at UIA_ButtonControlTypeId.
    static constexpr const char* names[] = {
        "Button", "Calendar", "CheckBox", "ComboBox", "Edit", "Hyperlink", "Image", "ListItem", "List",
        "Menu", "MenuBar", "MenuItem", "ProgressBar", "RadioButton", "ScrollBar", "Slider", "Spinner",
        "StatusBar", "Tab", "TabItem", "Text", "ToolBar", "ToolTip", "Tree", "TreeItem", "Custom", "Group",
        "Thumb", "DataGrid", "DataItem", "Document", "SplitButton", "Window", "Pane", "Header", "HeaderItem",
        "Table", "TitleBar", "Separator", "SemanticZoom", "AppBar"
    };
    if (id < UIA_ButtonControlTypeId || id > UIA_AppBarControlTypeId) return "Custom";
    return names[id - UIA_ButtonControlTypeId];
}

bool interactiveControl(CONTROLTYPEID id) {
    switch (id) {
    case UIA_ButtonControlTypeId: case UIA_EditControlTypeId: case UIA_DocumentControlTypeId:
    case UIA_ComboBoxControlTypeId: case UIA_CheckBoxControlTypeId: case UIA_RadioButtonControlTypeId:
    case UIA_MenuItemControlTypeId: case UIA_TabItemControlTypeId: case UIA_HyperlinkControlTypeId:
    case UIA_ListItemControlTypeId: case UIA_TreeItemControlTypeId: return true;
    default: return false;
    }
}

struct UiProperty {
    VARIANT value{};
    ~UiProperty() { VariantClear(&value); }
    bool available(IUIAutomationElement* node, PROPERTYID prop) {
        return SUCCEEDED(node->GetCachedPropertyValue(prop,&value)) &&
               value.vt==VT_BOOL && value.boolVal==VARIANT_TRUE;
    }
};

// UIA runtime ids are meaningful only while this element is alive. They are
// never supplied by an MCP caller; the parent issues expiring references.
Json runtimeId(IUIAutomationElement* node) {
    UiProperty prop;
    if (FAILED(node->GetCachedPropertyValue(UIA_RuntimeIdPropertyId,&prop.value)) ||
        prop.value.vt!=(VT_ARRAY | VT_I4) || !prop.value.parray) return nullptr;
    auto* arr=prop.value.parray;
    LONG low=0,high=0;
    if (SafeArrayGetDim(arr)!=1 || FAILED(SafeArrayGetLBound(arr,1,&low)) ||
        FAILED(SafeArrayGetUBound(arr,1,&high)) || low!=0 || high<0 || high>=64) return nullptr;
    Json values=Json::array();
    for (LONG i=0;i<=high;++i) {
        LONG item=0;
        if (FAILED(SafeArrayGetElement(arr,&i,&item))) return nullptr;
        values.push_back(item);
    }
    return values;
}

struct UiTree {
    ComPtr<IUIAutomationTreeWalker> walker;
    ComPtr<IUIAutomationCacheRequest> cache;
    Json elements = Json::array();
    const Json* expected=nullptr;
    ComPtr<IUIAutomationElement> matched;
    bool duplicate=false;
    size_t limit = 120;
    int depthLimit = 6, visited = 0;
    const ULONGLONG started = GetTickCount64();

    bool done() const {
        return elements.size() >= limit || visited >= 1500 || GetTickCount64() - started >= 8000;
    }

    void add(IUIAutomationElement* node, int depth) {
        BOOL hidden = TRUE;
        RECT r{};
        CONTROLTYPEID id = 0;
        if (FAILED(node->get_CachedIsOffscreen(&hidden)) || hidden ||
            FAILED(node->get_CachedBoundingRectangle(&r)) || IsRectEmpty(&r) ||
            FAILED(node->get_CachedControlType(&id))) return;
        BOOL password=TRUE,enabled=FALSE;
        const bool sensitive=FAILED(node->get_CachedIsPassword(&password)) || password;
        const bool usable=!sensitive && SUCCEEDED(node->get_CachedIsEnabled(&enabled)) && enabled;
        UiString name, aid;
        node->get_CachedName(&name.value);
        node->get_CachedAutomationId(&aid.value);
        if (!SysStringLen(name.value) && !SysStringLen(aid.value) && !interactiveControl(id)) return;
        const auto width = static_cast<int64_t>(r.right) - r.left;
        const auto height = static_cast<int64_t>(r.bottom) - r.top;
        Json item={{"type", controlType(id)}, {"name", sensitive?string{}:name.text(120)}, {"automation_id", aid.text(256)},
            {"depth", depth}, {"x", r.left}, {"y", r.top}, {"width", width}, {"height", height},
            {"center_x", static_cast<int>(std::nearbyint(r.left + width / 2.0))},
            {"center_y", static_cast<int>(std::nearbyint(r.top + height / 2.0))}};
        Json actions=Json::array();
        UiProperty invoke,value;
        if (usable && invoke.available(node,UIA_IsInvokePatternAvailablePropertyId)) actions.push_back("invoke");
        if (usable && id==UIA_EditControlTypeId && value.available(node,UIA_IsValuePatternAvailablePropertyId)) {
            UiProperty ro;
            if (SUCCEEDED(node->GetCachedPropertyValue(UIA_ValueIsReadOnlyPropertyId,&ro.value)) &&
                ro.value.vt==VT_BOOL && ro.value.boolVal==VARIANT_FALSE) actions.push_back("set_value");
        }
        if (!actions.empty() && SysStringLen(name.value)<=120 && SysStringLen(aid.value)<=256) {
            auto runtime=runtimeId(node);
            int pid=0;
            if (!runtime.is_null() && SUCCEEDED(node->get_CachedProcessId(&pid)) && pid>0) {
                item["actions"]=actions;
                item["_identity"]={{"runtime",runtime},{"pid",pid},{"type",id},{"name",item["name"]},
                    {"automation_id",item["automation_id"]},{"actions",actions}};
                if (expected && item["_identity"]==*expected) {
                    if (matched) duplicate=true;
                    else matched=node;
                }
            }
        }
        elements.push_back(std::move(item));
    }

    void visit(IUIAutomationElement* node, int depth) {
        ++visited;
        add(node, depth);
        if (depth >= depthLimit || done()) return;
        ComPtr<IUIAutomationElement> child;
        if (FAILED(walker->GetFirstChildElementBuildCache(node, cache.Get(), &child))) return;
        while (child && !done()) {
            visit(child.Get(), depth + 1);
            if (done()) break;
            ComPtr<IUIAutomationElement> next;
            if (FAILED(walker->GetNextSiblingElementBuildCache(child.Get(), cache.Get(), &next))) break;
            child = std::move(next);
        }
    }
};

Json uiTree(const Json& args, const Json* expected=nullptr) {
    HWND window = targetWindow(args);
    DWORD owner=0;
    require(GetWindowThreadProcessId(window,&owner)!=0 && owner && !IsIconic(window),"WINDOW_NOT_VISIBLE");
    std::optional<AutomationClient> local;
    auto& scope = cacheEnabled ? cachedClient : local;
    if (!scope) scope.emplace();
    auto* client = scope->client.Get();
    UiTree tree;
    tree.expected=expected;
    const int maxItems = number(args, "max_items", 120), maxDepth = number(args, "max_depth", 6);
    if (maxItems) tree.limit = std::clamp(maxItems, 1, 500);
    if (maxDepth) tree.depthLimit = std::clamp(maxDepth, 1, 12);
    checked(client->get_ControlViewWalker(&tree.walker), "UIA control walker");
    checked(client->CreateCacheRequest(&tree.cache), "UIA cache request");
    for (auto prop : {UIA_ControlTypePropertyId, UIA_NamePropertyId, UIA_AutomationIdPropertyId,
            UIA_IsOffscreenPropertyId, UIA_BoundingRectanglePropertyId,UIA_RuntimeIdPropertyId,
            UIA_IsEnabledPropertyId,UIA_IsPasswordPropertyId,UIA_ProcessIdPropertyId,
            UIA_IsInvokePatternAvailablePropertyId,UIA_IsValuePatternAvailablePropertyId,UIA_ValueIsReadOnlyPropertyId})
        checked(tree.cache->AddProperty(prop), "UIA cache property");
    ComPtr<IUIAutomationElement> root;
    checked(client->ElementFromHandleBuildCache(window, tree.cache.Get(), &root), "UIA element from window");
    require(root.Get() != nullptr, "Cannot inspect UIAutomation element");
    UiString title;
    root->get_CachedName(&title.value);
    tree.visit(root.Get(), 0);
    requireDesktop();
    if (expected) {
        auto* node=tree.matched.Get();
        require(node && !tree.duplicate,"ELEMENT_STALE: read ui_tree again; no action taken");
        const auto action=args.at("action").get<string>();
        const auto& actions=expected->at("actions");
        require(std::find(actions.begin(),actions.end(),action)!=actions.end(),"ELEMENT_UNSUPPORTED");
        auto recheck=[&]() {
            DWORD now=0;BOOL enabled=FALSE,password=TRUE,hidden=TRUE;int pid=0;
            UiString currentName,currentAid;
            CONTROLTYPEID currentType=0;
            require(SUCCEEDED(node->get_CurrentIsEnabled(&enabled)) && enabled &&
                SUCCEEDED(node->get_CurrentIsPassword(&password)) && !password &&
                SUCCEEDED(node->get_CurrentIsOffscreen(&hidden)) && !hidden &&
                SUCCEEDED(node->get_CurrentControlType(&currentType)) && currentType==expected->at("type") &&
                SUCCEEDED(node->get_CurrentName(&currentName.value)) && currentName.text()==expected->at("name") &&
                SUCCEEDED(node->get_CurrentAutomationId(&currentAid.value)) && currentAid.text()==expected->at("automation_id") &&
                SUCCEEDED(node->get_CurrentProcessId(&pid)) && expected->at("pid")==pid &&
                GetWindowThreadProcessId(window,&now) && now==owner && visible(window) && !IsIconic(window),"ELEMENT_STALE");
            requireDesktop();
        };
        if (action=="invoke") {
            ComPtr<IUIAutomationInvokePattern> pattern;
            checked(node->GetCurrentPatternAs(UIA_InvokePatternId,IID_PPV_ARGS(&pattern)),"UIA Invoke pattern");
            require(pattern.Get()!=nullptr,"ELEMENT_UNSUPPORTED");
            recheck();
            checked(pattern->Invoke(),"UIA Invoke; observe before retrying");
        } else {
            require(action=="set_value","ELEMENT_UNSUPPORTED");
            const auto text=wide(args.at("text").get<string>());
            UiString replacement;
            replacement.value=SysAllocStringLen(text.data(),static_cast<UINT>(text.size()));
            require(replacement.value!=nullptr,"UIA value allocation failed");
            ComPtr<IUIAutomationValuePattern> pattern;
            checked(node->GetCurrentPatternAs(UIA_ValuePatternId,IID_PPV_ARGS(&pattern)),"UIA Value pattern");
            BOOL readonly=TRUE;
            require(pattern && SUCCEEDED(pattern->get_CurrentIsReadOnly(&readonly)) && !readonly,"ELEMENT_READ_ONLY");
            recheck();
            checked(pattern->SetValue(replacement.value),"UIA SetValue; observe before retrying");
        }
        return {{"hwnd",handleValue(window)},{"action",action},{"backend","uia"},{"dispatched",true},{"verify_with","ui_tree"}};
    }
    const auto count = tree.elements.size();
    return {{"hwnd", handleValue(window)}, {"window_title", title.text()}, {"count", count},{"backend","uia"},
        {"visited_nodes", tree.visited}, {"elements", std::move(tree.elements)}};
}

WORD virtualKey(wstring token) {
    for (auto& c : token) if (c >= L'a' && c <= L'z') c -= L'a' - L'A';
    if (token.size() == 1 && ((token[0] >= L'0' && token[0] <= L'9') || (token[0] >= L'A' && token[0] <= L'Z')))
        return token[0];
    for (int i = 1; i <= 24; ++i) if (token == L"F" + std::to_wstring(i)) return static_cast<WORD>(VK_F1 + i - 1);
    for (int i = 0; i <= 9; ++i) if (token == L"NUMPAD" + std::to_wstring(i)) return static_cast<WORD>(VK_NUMPAD0 + i);
    struct NamedKey { std::wstring_view name; WORD code; };
    static constexpr NamedKey keys[] = {
        {L"CTRL", VK_CONTROL}, {L"CONTROL", VK_CONTROL}, {L"ALT", VK_MENU}, {L"SHIFT", VK_SHIFT},
        {L"WIN", VK_LWIN}, {L"LWIN", VK_LWIN}, {L"RWIN", VK_RWIN}, {L"META", VK_LWIN},
        {L"ENTER", VK_RETURN}, {L"RETURN", VK_RETURN}, {L"TAB", VK_TAB}, {L"ESC", VK_ESCAPE},
        {L"ESCAPE", VK_ESCAPE}, {L"SPACE", VK_SPACE}, {L"BACKSPACE", VK_BACK}, {L"BS", VK_BACK}, {L"BACK", VK_BACK},
        {L"DELETE", VK_DELETE}, {L"DEL", VK_DELETE}, {L"INSERT", VK_INSERT}, {L"INS", VK_INSERT},
        {L"HOME", VK_HOME}, {L"END", VK_END}, {L"PAGEUP", VK_PRIOR}, {L"PGUP", VK_PRIOR},
        {L"PAGEDOWN", VK_NEXT}, {L"PGDN", VK_NEXT}, {L"UP", VK_UP}, {L"DOWN", VK_DOWN},
        {L"LEFT", VK_LEFT}, {L"RIGHT", VK_RIGHT}, {L"/", VK_OEM_2}, {L"?", VK_OEM_2},
        {L",", VK_OEM_COMMA}, {L".", VK_OEM_PERIOD}, {L"-", VK_OEM_MINUS}, {L"MINUS", VK_OEM_MINUS},
        {L"=", VK_OEM_PLUS}, {L"+", VK_OEM_PLUS}, {L"PLUS", VK_OEM_PLUS}, {L"[", VK_OEM_4}, {L"]", VK_OEM_6},
        {L"\\", VK_OEM_5}, {L";", VK_OEM_1}, {L"'", VK_OEM_7}, {L"`", VK_OEM_3}, {L"~", VK_OEM_3},
        {L"CAPSLOCK", VK_CAPITAL}, {L"NUMLOCK", VK_NUMLOCK}, {L"SCROLLLOCK", VK_SCROLL}, {L"APPS", VK_APPS},
        {L"PAUSE", VK_PAUSE}, {L"PRINTSCREEN", VK_SNAPSHOT}, {L"PRTSC", VK_SNAPSHOT}, {L"SNAPSHOT", VK_SNAPSHOT},
        {L"ADD", VK_ADD}, {L"SUBTRACT", VK_SUBTRACT}, {L"DIVIDE", VK_DIVIDE}, {L"MULTIPLY", VK_MULTIPLY},
        {L"DECIMAL", VK_DECIMAL}, {L"VOLUMEUP", VK_VOLUME_UP}, {L"VOLUMEDOWN", VK_VOLUME_DOWN},
        {L"VOLUMEMUTE", VK_VOLUME_MUTE}, {L"MEDIAPLAYPAUSE", VK_MEDIA_PLAY_PAUSE}
    };
    for (const auto& key : keys) if (key.name == token) return key.code;
    throw runtime_error("Unsupported key token: " + utf8(token));
}

INPUT keyInput(WORD vk, WORD unicode = 0) {
    INPUT input{};
    input.type = INPUT_KEYBOARD;
    input.ki.wVk = vk;
    if (vk) {
        const UINT scan = MapVirtualKeyW(vk, MAPVK_VK_TO_VSC_EX);
        input.ki.wScan = static_cast<WORD>(scan & 0xff);
        if ((scan >> 8) == 0xe0 || (vk >= VK_PRIOR && vk <= VK_DOWN) || vk == VK_INSERT || vk == VK_DELETE)
            input.ki.dwFlags = KEYEVENTF_EXTENDEDKEY;
    } else {
        input.ki.wScan = unicode;
        input.ki.dwFlags = KEYEVENTF_UNICODE;
    }
    return input;
}

INPUT keyUp(INPUT down) {
    down.ki.dwFlags |= KEYEVENTF_KEYUP;
    return down;
}

// Each batch is either a full chord (downs, reversed ups) or adjacent pairs.
// Never repeat a partial delivery. Only release keys we successfully pressed.
void sendKeys(std::vector<INPUT>& inputs, bool chord) {
    const auto count = static_cast<UINT>(inputs.size());
    const auto sent = SendInput(count, inputs.data(), sizeof(INPUT));
    if (sent == count) return;
    const auto pending = chord ? std::min(sent, count - sent) : sent % 2;
    if (pending) {
        INPUT up = keyUp(inputs[sent - 1]);
        SendInput(pending, chord ? inputs.data() + count - pending : &up, sizeof(INPUT));
    }
    throw runtime_error("SendInput blocked or incomplete; check foreground window and Windows UIPI permissions.");
}

Json hotkey(const Json& args) {
    const auto original = args.value("keys", "");
    const auto keys = trim(wide(original));
    require(!keys.empty(), "keys cannot be empty for hotkey.");
    std::vector<INPUT> events;
    size_t start = 0;
    while (start < keys.size()) {
        require(events.size() < 32, "Too many hotkey tokens");
        const auto end = keys.find(L'+', start);
        auto token = trim(keys.substr(start, end - start));
        if (token.empty() && end == keys.size() - 1) token = L"+";
        else require(end != keys.size() - 1, "Incomplete hotkey");
        events.push_back(keyInput(virtualKey(token)));
        if (end == wstring::npos) break;
        start = end + 1;
    }
    for (size_t i = events.size(); i; --i) events.push_back(keyUp(events[i - 1]));
    sendKeys(events, true);
    return {{"action", "hotkey"}, {"keys", original}};
}

Json typeText(const Json& args) {
    const auto text = wide(args.value("text", ""));
    const HWND foreground = GetForegroundWindow();
    require(foreground || text.empty(), "No active foreground window.");
    std::vector<INPUT> events;
    events.reserve(1026);
    for (size_t i = 0; i < text.size(); ++i) {
        auto ch = text[i];
        if (ch == L'\r') {
            if (i + 1 < text.size() && text[i + 1] == L'\n') ++i;
            ch = L'\n';
        }
        const INPUT down = ch == L'\n' ? keyInput(VK_RETURN) : ch == L'\t' ? keyInput(VK_TAB) : keyInput(0, ch);
        events.push_back(down);
        events.push_back(keyUp(down));
        if (i + 1 == text.size() || (events.size() >= 1024 && !IS_HIGH_SURROGATE(ch))) {
            requireDesktop();
            require(GetForegroundWindow() == foreground, "FOREGROUND_CHANGED: typing stopped");
            sendKeys(events, false);
            events.clear();
        }
    }
    return {{"action", "type"}, {"length", text.size()}};
}

POINT cursor() {
    POINT p{};
    if (!GetCursorPos(&p)) winError("GetCursorPos");
    return p;
}

void moveCursor(POINT p) {
    if (!SetCursorPos(p.x, p.y)) winError("SetCursorPos");
    const auto actual = cursor();
    require(actual.x == p.x && actual.y == p.y, "Cursor position unavailable or clipped");
}

INPUT mouseInput(DWORD flags, int delta = 0) {
    INPUT event{};
    event.type = INPUT_MOUSE;
    event.mi.dwFlags = flags;
    event.mi.mouseData = static_cast<DWORD>(delta);
    return event;
}

void sendMouse(INPUT event) {
    require(SendInput(1, &event, sizeof(INPUT)) == 1, "Mouse input blocked; check Windows UIPI permissions.");
}

bool mouseAction(const string& action) {
    return action == "click" || action == "right_click" || action == "middle_click" || action == "double_click"
        || action == "move" || action == "scroll" || action == "drag";
}

// A window screenshot can include pixels behind other windows. Bind the
// physical points to the same top-level window, without replacing the normal
// guard's more specific WindowFromPoint child with its root.
struct MouseFrame {
    const Json& binding;
    DWORD pid;
    RECT bounds;
    POINT start, destination;

    MouseFrame(const Json& args, const string& action) : binding(args.at("_frame_window")) {
        require(binding.is_object() && binding.size() == 6 && mouseAction(action), "INVALID_WINDOW_FRAME");
        integer(binding, "hwnd", 1, UINT32_MAX);
        pid = static_cast<DWORD>(integer(binding, "pid", 1, UINT32_MAX));
        const auto x = integer(binding, "x"), y = integer(binding, "y");
        const auto width = integer(binding, "width", 1, 32767), height = integer(binding, "height", 1, 32767);
        require(width * height <= maxPixels && x + width <= LONG_MAX && y + height <= LONG_MAX, "INVALID_WINDOW_FRAME");
        bounds = {static_cast<LONG>(x), static_cast<LONG>(y), static_cast<LONG>(x + width), static_cast<LONG>(y + height)};
        destination = {static_cast<LONG>(integer(args, "x")), static_cast<LONG>(integer(args, "y"))};
        start = action == "drag" ? POINT{static_cast<LONG>(integer(args, "from_x")),
            static_cast<LONG>(integer(args, "from_y"))} : destination;
    }

    HWND validate(bool afterMove = false) const {
        const HWND window = targetWindow(binding); // Re-enumerate this desktop on every check.
        DWORD owner = 0;
        RECT current{}, extended{};
        require(GetWindowThreadProcessId(window, &owner) && owner == pid && !IsIconic(window)
            && GetWindowRect(window, &current) && (EqualRect(&bounds, &current)
            || (SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, &extended, sizeof(extended)))
                && EqualRect(&bounds, &extended))), "WINDOW_CHANGED: capture the window again");
        auto hit = [&](POINT point) {
            require(PtInRect(&bounds, point) && MonitorFromPoint(point, MONITOR_DEFAULTTONULL), "POINT_OUTSIDE_WINDOW");
            const HWND child = WindowFromPoint(point);
            require(child && GetAncestor(child, GA_ROOT) == window, "WINDOW_OBSCURED: capture the window again");
            return child;
        };
        if (start.x != destination.x || start.y != destination.y) hit(destination);
        const HWND target = hit(start);
        if (afterMove) {
            const auto actual = cursor();
            require(actual.x == start.x && actual.y == start.y, "Cursor moved before mouse action");
        }
        return target;
    }
};

void drag(POINT from, POINT to, const std::optional<MouseFrame>& frame) {
    require(MonitorFromPoint(from, MONITOR_DEFAULTTONULL) != nullptr, "Drag start outside desktop");
    moveCursor(from);
    Sleep(30);
    requireDesktop();
    if (frame) frame->validate(true);
    sendMouse(mouseInput(MOUSEEVENTF_LEFTDOWN));
    const INPUT release = mouseInput(MOUSEEVENTF_LEFTUP);
    try {
        Sleep(40);
        for (int i = 1; i <= 10; ++i) {
            requireDesktop();
            const auto x = from.x + (static_cast<double>(to.x) - from.x) * i / 10;
            const auto y = from.y + (static_cast<double>(to.y) - from.y) * i / 10;
            moveCursor({std::lround(x), std::lround(y)});
            Sleep(12);
        }
    } catch (...) {
        sendMouse(release);
        throw;
    }
    sendMouse(release);
}

Json mouse(const Json& args, const string& action) {
    DWORD down = MOUSEEVENTF_LEFTDOWN, up = MOUSEEVENTF_LEFTUP;
    if (action == "right_click") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
    else if (action == "middle_click") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
    else if (!mouseAction(action)) throw runtime_error("Unknown gui_action: " + action);
    const int delta = number(args, "delta", -360);
    const bool positioned = has(args, "x") && has(args, "y");
    require(has(args, "x") == has(args, "y"), "Provide both x and y.");
    require(action != "drag" || positioned, "x and y destination coordinates are required for drag.");
    const POINT current = cursor();
    const POINT target{number(args, "x", current.x), number(args, "y", current.y)};
    require(MonitorFromPoint(target, MONITOR_DEFAULTTONULL) != nullptr, "Mouse target outside desktop");
    std::optional<MouseFrame> frame;
    if (args.contains("_frame_window")) frame.emplace(args, action).validate();
    if (action == "drag") {
        drag({number(args, "from_x", current.x), number(args, "from_y", current.y)}, target, frame);
    } else {
        if (positioned) {
            moveCursor(target);
            Sleep(15);
            const auto actual = cursor();
            require(actual.x == target.x && actual.y == target.y, "Cursor moved before mouse action");
        }
        requireDesktop();
        if (frame) frame->validate(true);
        if (action == "scroll") sendMouse(mouseInput(MOUSEEVENTF_WHEEL, delta));
        else if (action != "move") {
            INPUT events[]{mouseInput(down), mouseInput(up), mouseInput(down), mouseInput(up)};
            const UINT count = action == "double_click" ? 4 : 2;
            const UINT sent = SendInput(count, events, sizeof(INPUT));
            if (sent % 2) sendMouse(mouseInput(up));
            require(sent == count, "Click blocked or incomplete; check Windows UIPI permissions.");
        }
    }
    const POINT result = cursor();
    return {{"action", action}, {"cursor_x", result.x}, {"cursor_y", result.y}};
}

struct ClipboardScope {
    HWND owner = nullptr;
    explicit ClipboardScope(bool writing = false) {
        // OpenClipboard(NULL) followed by EmptyClipboard leaves no owner and
        // makes SetClipboardData fail. A message-only owner never takes focus.
        if (writing) {
            owner = CreateWindowExW(0, L"STATIC", L"", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, nullptr, nullptr);
            if (!owner) winError("Create clipboard owner");
        }
        for (int i = 0; i < 10; ++i) {
            if (OpenClipboard(owner)) return;
            Sleep(20);
        }
        if (owner) DestroyWindow(owner);
        throw runtime_error("Clipboard unavailable or busy");
    }
    ~ClipboardScope() {
        CloseClipboard();
        if (owner) DestroyWindow(owner);
    }
};

struct GlobalLockScope {
    HGLOBAL handle;
    void* data;
    explicit GlobalLockScope(HGLOBAL memory) : handle(memory), data(GlobalLock(memory)) {
        if (!data) winError("GlobalLock");
    }
    ~GlobalLockScope() { GlobalUnlock(handle); }
};

struct TextMemory {
    HGLOBAL block = nullptr;
    ~TextMemory() { if (block) GlobalFree(block); }
};

Json setClipboardText(const wstring& text) {
    TextMemory memory;
    if (!text.empty()) {
        const size_t bytes = (text.size() + 1) * sizeof(wchar_t);
        memory.block = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes);
        if (!memory.block) winError("GlobalAlloc");
        GlobalLockScope locked(memory.block);
        std::memcpy(locked.data, text.c_str(), bytes);
    }
    ClipboardScope clipboard(true);
    requireDesktop();
    if (!EmptyClipboard()) winError("EmptyClipboard");
    if (memory.block) {
        if (!SetClipboardData(CF_UNICODETEXT, memory.block)) winError("SetClipboardData");
        memory.block = nullptr; // Clipboard now owns this allocation.
    }
    return {{"ok", true}, {"length", text.size()}};
}

Json getClipboardText() {
    ClipboardScope clipboard;
    if (!IsClipboardFormatAvailable(CF_UNICODETEXT)) return {{"text", ""}};
    auto block = static_cast<HGLOBAL>(GetClipboardData(CF_UNICODETEXT));
    if (!block) winError("GetClipboardData(text)");
    const auto bytes = GlobalSize(block);
    require(bytes >= sizeof(wchar_t) && bytes <= maxBytes, "Invalid or oversized clipboard text");
    GlobalLockScope locked(block);
    const auto text = static_cast<const wchar_t*>(locked.data);
    const auto limit = bytes / sizeof(wchar_t);
    const auto length = wcsnlen_s(text, limit);
    require(length < limit, "Unterminated clipboard text");
    return {{"text", utf8({text, length})}};
}

string base64(const BYTE* data, DWORD size) {
    constexpr DWORD flags = CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF;
    DWORD length = 0;
    if (!CryptBinaryToStringA(data, size, flags, nullptr, &length)) winError("Base64 size");
    string result(length, '\0');
    if (!CryptBinaryToStringA(data, size, flags, result.data(), &length)) winError("Base64 encode");
    result.resize(length);
    return result;
}

void imageBounds(UINT width, UINT height) {
    require(width && height && width <= 32767 && height <= 32767 && static_cast<int64_t>(width) * height <= maxPixels,
        "Invalid or oversized clipboard image");
}

// Re-encode only the pixels, not arbitrary PNG metadata or bytes past IEND.
Json encodeClipboardImage(IWICImagingFactory* factory, IWICBitmapSource* source) {
    UINT width = 0, height = 0;
    checked(source->GetSize(&width, &height), "Get bitmap dimensions");
    imageBounds(width, height);
    ComPtr<IStream> output;
    checked(CreateStreamOnHGlobal(nullptr, TRUE, &output), "Create image stream");
    ComPtr<IWICBitmapEncoder> encoder;
    checked(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, &encoder), "Create PNG encoder");
    checked(encoder->Initialize(output.Get(), WICBitmapEncoderNoCache), "Initialize PNG encoder");
    ComPtr<IWICBitmapFrameEncode> frame;
    checked(encoder->CreateNewFrame(&frame, nullptr), "Create PNG frame");
    checked(frame->Initialize(nullptr), "Initialize PNG frame");
    checked(frame->SetSize(width, height), "Set PNG dimensions");
    WICPixelFormatGUID format = GUID_WICPixelFormat32bppBGRA;
    checked(frame->SetPixelFormat(&format), "Set PNG pixel format");
    ComPtr<IWICBitmapSource> converted;
    checked(WICConvertBitmapSource(format, source, &converted), "Convert bitmap");
    checked(frame->WriteSource(converted.Get(), nullptr), "Write PNG pixels");
    checked(frame->Commit(), "Commit PNG frame");
    checked(encoder->Commit(), "Commit PNG");
    STATSTG stat{};
    checked(output->Stat(&stat, STATFLAG_NONAME), "Query PNG size");
    require(stat.cbSize.QuadPart && stat.cbSize.QuadPart <= maxBytes, "Clipboard PNG exceeds 64 MiB");
    HGLOBAL block = nullptr;
    checked(GetHGlobalFromStream(output.Get(), &block), "Read PNG stream");
    GlobalLockScope locked(block);
    return {{"has_image", true}, {"width", width}, {"height", height},
        {"base64", base64(static_cast<const BYTE*>(locked.data), stat.cbSize.LowPart)}};
}

Json getClipboardImage() {
    ComScope com(COINIT_MULTITHREADED);
    ComPtr<IWICImagingFactory> factory;
    checked(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory)), "WIC factory");
    std::vector<BYTE> png;
    ComPtr<IWICBitmap> bitmap;
    {
        ClipboardScope clipboard;
        UINT format = RegisterClipboardFormatW(L"PNG");
        if (!format || !IsClipboardFormatAvailable(format)) format = RegisterClipboardFormatW(L"image/png");
        if (format && IsClipboardFormatAvailable(format)) {
            auto block = static_cast<HGLOBAL>(GetClipboardData(format));
            if (!block) winError("GetClipboardData(PNG)");
            const auto bytes = GlobalSize(block);
            require(bytes && bytes <= maxBytes, "Invalid or oversized clipboard PNG");
            GlobalLockScope locked(block);
            const auto data = static_cast<const BYTE*>(locked.data);
            png.assign(data, data + bytes);
        } else if (IsClipboardFormatAvailable(CF_BITMAP)) {
            // Windows synthesizes CF_BITMAP for DIB/DIBV5. Its alpha is undefined.
            auto handle = static_cast<HBITMAP>(GetClipboardData(CF_BITMAP));
            BITMAP info{};
            if (!handle || !GetObjectW(handle, sizeof(info), &info)) winError("GetClipboardData(bitmap)");
            imageBounds(info.bmWidth, info.bmHeight);
            checked(factory->CreateBitmapFromHBITMAP(handle, nullptr, WICBitmapIgnoreAlpha, &bitmap), "Copy clipboard bitmap");
        } else return {{"has_image", false}};
    }
    if (bitmap) return encodeClipboardImage(factory.Get(), bitmap.Get());
    ComPtr<IWICStream> input;
    checked(factory->CreateStream(&input), "Create PNG input");
    checked(input->InitializeFromMemory(png.data(), static_cast<DWORD>(png.size())), "Read clipboard PNG");
    ComPtr<IWICBitmapDecoder> decoder;
    checked(factory->CreateDecoder(GUID_ContainerFormatPng, nullptr, &decoder), "Create PNG decoder");
    checked(decoder->Initialize(input.Get(), WICDecodeMetadataCacheOnDemand), "Decode clipboard PNG");
    ComPtr<IWICBitmapFrameDecode> frame;
    checked(decoder->GetFrame(0, &frame), "Read clipboard PNG frame");
    return encodeClipboardImage(factory.Get(), frame.Get());
}

// Compare the desktop before entering the queue with the one receiving the
// actual action. Never reuse a stale title match or blindly replay input.
Json desktopContext(const string& tool, const Json& args) {
    const auto action=args.value("action", "");
    Json guard={{"session_id",requireDesktop()},{"remote_session",remoteDesktopSession()}};
    const bool frameBound = args.contains("_frame_window");
    require(!frameBound || (tool == "gui_action" && mouseAction(action)), "INVALID_WINDOW_FRAME");
    if (tool=="clipboard") {
        guard["route"]="clipboard";
        if(action=="set_text") guard["sequence"]=GetClipboardSequenceNumber();
        return guard;
    }
    require(tool=="gui_action" || tool=="window_app", "Unknown desktop tool");
    const auto output=defaultDesktopOutput();
    const bool semantic=tool=="gui_action" && (action=="ui_tree" || action=="invoke" || action=="set_value");
    require(!output.identity.empty() || semantic || (tool=="window_app" && action=="list"), "NO_DISPLAY");
    guard["route"]=output.identity.empty()?"window":output.route;
    guard["identity"]=output.identity;
    if (!IsRectEmpty(&output.preferred)) {
        const auto& r=output.preferred;
        guard["preferred_bounds"]={{"x",r.left},{"y",r.top},{"width",r.right-r.left},{"height",r.bottom-r.top}};
    }
    HWND target=nullptr;
    if ((tool=="window_app" && action!="launch" && action!="list") || semantic) {
        target=targetWindow(args);
        if (!IsRectEmpty(&output.preferred) && !has(args,"hwnd") && !has(args,"title") && !has(args,"window_title")) {
            RECT bounds{},hit{};
            require(GetWindowRect(target,&bounds) && IntersectRect(&hit,&bounds,&output.preferred),
                    "FOREGROUND_CHANGED: foreground is outside the preferred display; select a window explicitly.");
        }
    } else if(tool=="gui_action") {
        HWND foreground=GetForegroundWindow();
        guard["foreground"]=handleValue(foreground);
        if (action=="type" || action=="hotkey") {
            require(foreground!=nullptr,"No active foreground window.");
            target=foreground;
            GUITHREADINFO info{};info.cbSize=sizeof(info);
            if(GetGUIThreadInfo(0,&info))guard["focus"]=handleValue(info.hwndFocus);
        } else if (frameBound) {
            const MouseFrame frame(args, action);
            target = frame.validate();
            guard["pointer"] = Json::array({frame.start.x, frame.start.y});
            // Pin both ends and the binding across the queue, including when
            // a later request accidentally omits the window constraint.
            guard["frame"] = {{"window", frame.binding}, {"action", action},
                {"destination", {frame.destination.x, frame.destination.y}}};
        } else {
            const bool dragAction=action=="drag";
            const char* xKey=dragAction?"from_x":"x";
            const char* yKey=dragAction?"from_y":"y";
            const auto current=cursor();
            const POINT pos{number(args,xKey,current.x),number(args,yKey,current.y)};
            guard["pointer"]=Json::array({pos.x,pos.y});
            target=WindowFromPoint(pos);
        }
    }
    if(target){
        DWORD pid=0;
        require(GetWindowThreadProcessId(target,&pid)!=0 && pid,"WINDOW_NOT_VISIBLE");
        guard["hwnd"]=handleValue(target);
        guard["pid"]=pid;
        if(!IsRectEmpty(&output.preferred)) {
            RECT bounds{}, overlap{};
            guard["on_preferred"]=GetWindowRect(target,&bounds) && IntersectRect(&overlap,&bounds,&output.preferred);
        }
    }
    return guard;
}

Json dispatch(const Json& request) {
    const auto name = request.at("name").get<string>();
    const auto& args = request.at("arguments");
    require(args.is_object(), "arguments must be an object");
    const auto action = args.value("action", "");
    if (name == "capture_target") { requireDesktop(); return captureTarget(args); }
    if (name == "pc_use_context") return desktopContext(args.at("tool").get<string>(),args);
    const auto& expected=request.at("guard");
    require(expected.is_object() && desktopContext(name,args)==expected,
        "DESKTOP_CHANGED: target, session or layout changed; observe again before acting.");
    requireDesktop();
    if (name == "window_app") {
        auto bound=args;
        if (expected.contains("hwnd")) bound["hwnd"]=expected.at("hwnd");
        auto value=windowApp(bound,action);
        if(action=="list") {
            requireDesktop();
            if (expected.contains("preferred_bounds")) {
                const auto& r=expected.at("preferred_bounds");
                const LONG x=r.at("x"),y=r.at("y"),w=r.at("width"),h=r.at("height");
                const RECT preferred{x,y,x+w,y+h};
                auto& windows=value.at("windows");
                for(auto& item:windows) {
                    const auto& b=item.at("bounds");
                    const LONG left=b.at("x"), top=b.at("y"), width=b.at("width"), height=b.at("height");
                    const RECT bounds{left,top,left+width,top+height};
                    RECT hit{};
                    item["on_preferred"]=!item.at("is_minimized").get<bool>() && IntersectRect(&hit,&bounds,&preferred);
                }
                std::stable_partition(windows.begin(),windows.end(),[](const Json& w){return w.at("on_preferred").get<bool>();});
            }
        }
        return value;
    }
    if (name == "gui_action") {
        if (action == "ui_tree" || action=="invoke" || action=="set_value") {
            auto bound=args;bound["hwnd"]=expected.at("hwnd");
            return uiTree(bound,action=="ui_tree"?nullptr:&args.at("_observed"));
        }
        if (action == "type") return typeText(args);
        if (action == "hotkey") return hotkey(args);
        return mouse(args, action);
    }
    if (name == "clipboard") {
        if (action == "get_text") {auto v=getClipboardText();requireDesktop();return v;}
        if (action == "set_text") return setClipboardText(wide(args.value("text", "")));
        if (action == "get_image") {auto v=getClipboardImage();requireDesktop();return v;}
        throw runtime_error("Unknown clipboard action: " + action);
    }
    throw runtime_error("Unknown automation request: " + name);
}

string readRequest() {
    string input;
    char buffer[16384];
    DWORD bytes = 0;
    HANDLE pipe = GetStdHandle(STD_INPUT_HANDLE);
    while (ReadFile(pipe, buffer, sizeof(buffer), &bytes, nullptr) && bytes) {
        const auto end = std::find(buffer, buffer + bytes, '\n');
        input.append(buffer, end);
        require(input.size() <= maxBytes, "Automation request exceeds 64 MiB");
        if (end != buffer + bytes) break;
    }
    return input;
}
} // namespace

void enableAutomationCache() noexcept {
    cacheEnabled = true;
}

void resetAutomationCache() noexcept {
    cacheEnabled = false;
    cachedClient.reset();
}

namespace {
template<class Reader>
int automationRequest(Reader readInput) try {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    string output;
    try {
        const auto input = readInput();
        output = dispatch(Json::parse(input.begin(), input.end())).dump();
    } catch (const std::exception& error) {
        resetAutomationCache();
        output = Json{{"error", error.what()}}.dump(-1, ' ', false, Json::error_handler_t::replace);
    } catch (...) {
        resetAutomationCache();
        output = R"({"error":"Unknown automation error"})";
    }
    // Append to the worker's bounded buffer once, even for large clipboard images.
    output.push_back('\n');
    if (pipeOutput(output.data(), output.size())) return 0;
    resetAutomationCache();
    return 1;
} catch (...) {
    // A failed reply allocation/write must not escape the ABI or replay input.
    resetAutomationCache();
    return 1;
}
} // namespace

extern "C" int pcmcp_automation_request(const char* bytes, size_t count) {
    return automationRequest([=] {
        require(count <= maxBytes, "Automation request exceeds 64 MiB");
        require(bytes || !count, "Missing automation request");
        return std::string_view(bytes ? bytes : "", count);
    });
}

extern "C" int pcmcp_automation() {
    return automationRequest(readRequest);
}
