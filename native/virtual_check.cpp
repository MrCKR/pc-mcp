// One-shot, unelevated helper. The broker owns the hard deadline for GPU calls.
#define _WIN32_WINNT 0x0A00
#include "capture.h"
#include "capture_route.h"
#include "pipe_output.h"
#include <bcrypt.h>
#include <dwmapi.h>
#include <roapi.h>
#include <atomic>
#include <cstdio>
#include <thread>

#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "bcrypt.lib")
#pragma comment(lib, "dwmapi.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "runtimeobject.lib")
#pragma comment(lib, "user32.lib")

extern "C" int pcmcp_owned_console_bounds(RECT* bounds);

namespace {
constexpr wchar_t className[] = L"PcMcp.PrivatePixelCheck";
constexpr int side = 24, cells = 4, width = cells * side, margin = 16;
constexpr int outerW = width + 2 * margin, outerH = side + 2 * margin;
constexpr int controlId = 1;

struct Failure { const char* code; };
void ensure(bool ok, const char* code) { if (!ok) throw Failure{code}; }

bool ordinaryToken() {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
    TOKEN_ELEVATION elevation{};
    DWORD bytes = 0;
    const bool ok = GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &bytes)
        && bytes == sizeof(elevation) && !elevation.TokenIsElevated;
    CloseHandle(token);
    return ok;
}

struct PhysicalPixels {
    DPI_AWARENESS_CONTEXT previous = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    ~PhysicalPixels() { if (previous) SetThreadDpiAwarenessContext(previous); }
};

DWORD lastInput() {
    LASTINPUTINFO info{sizeof(info)};
    ensure(GetLastInputInfo(&info) != FALSE, "INPUT_UNKNOWN");
    return info.dwTime;
}

// Also reject transparent/disabled overlays that hit testing alone could miss.
struct Visibility { HWND popup; RECT area; bool reached = false; };
BOOL CALLBACK inspectAbove(HWND window, LPARAM param) {
    auto& v = *reinterpret_cast<Visibility*>(param);
    if (window == v.popup) { v.reached = true; return FALSE; }
    if (!IsWindowVisible(window) || IsIconic(window)) return TRUE;
    RECT bounds{}, overlap{};
    return GetWindowRect(window, &bounds) && !IntersectRect(&overlap, &bounds, &v.area);
}

struct Probe {
    RECT screen{}, outer{}, target{}, crop{};
    HMONITOR monitor = nullptr;
    CaptureOutput output;
    DWORD input = 0, threadId = GetCurrentThreadId();
    HWND foreground = GetForegroundWindow(), popup = nullptr, child = nullptr;
    HINSTANCE instance = GetModuleHandleW(nullptr);
    ATOM atom = 0;
    COLORREF colors[2][cells]{};
    std::atomic<bool> cancelled{false};
    // Only the window thread changes the control state or paints.
    enum State { Initial, Armed, Notifying, Clicked } state = Initial;
    int painted = -1;

    bool close() {
        if (!popup) return true;
        if (!owns(popup) || !DestroyWindow(popup)) return false; // destroys its child, too
        popup = child = nullptr;
        return true;
    }

    ~Probe() {
        close();
        if (atom) UnregisterClassW(className, instance);
    }

    bool owns(HWND window) const {
        DWORD pid = 0;
        return window && GetWindowThreadProcessId(window, &pid) == threadId && pid == GetCurrentProcessId()
            && GetClassLongPtrW(window, GCW_ATOM) == atom
            && GetWindowLongPtrW(window, GWLP_USERDATA) == reinterpret_cast<LONG_PTR>(this);
    }

    void guard(bool visible = true) const {
        RECT now{};
        ensure(pcmcp_owned_console_bounds(&now) == 1 && EqualRect(&now, &screen), "DISPLAY_CHANGED");
        MONITORINFO info{sizeof(info)};
        ensure(monitor && MonitorFromRect(&target, MONITOR_DEFAULTTONULL) == monitor
            && GetMonitorInfoW(monitor, &info) && EqualRect(&info.rcMonitor, &screen), "DISPLAY_CHANGED");
        const auto route = captureOutput(target);
        ensure(route.route == "virtual" && !output.identity.empty() && route.identity == output.identity,
               "DISPLAY_CHANGED");
        // Check the actual hidden placement too, before allowing the popup to show.
        RECT a{}, b{};
        if (popup || visible)
            ensure(owns(popup) && GetWindowRect(popup, &a) && EqualRect(&a, &outer), "WINDOW_CHANGED");
        if (child || visible)
            ensure(owns(child) && GetParent(child) == popup && GetDlgItem(popup, controlId) == child
                && GetWindowRect(child, &b) && EqualRect(&b, &target), "WINDOW_CHANGED");
        if (visible) {
            DWORD cloaked = 0;
            ensure(IsWindowVisible(child) && IsWindowEnabled(child) && !IsIconic(popup)
                && SUCCEEDED(DwmGetWindowAttribute(popup, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && !cloaked,
                "WINDOW_CHANGED");
            Visibility v{popup, target};
            EnumWindows(inspectAbove, reinterpret_cast<LPARAM>(&v));
            ensure(v.reached && WindowFromPoint({target.left + width / 2, target.top + side / 2}) == child,
                   "WINDOW_COVERED");
        }
        POINT cursor{};
        ensure(!cancelled && GetForegroundWindow() == foreground && GetCursorPos(&cursor)
            && !PtInRect(&outer, cursor) && lastInput() == input, "ACTIVITY_DETECTED");
    }

    void paint(HWND window) {
        PAINTSTRUCT ps{};
        HDC dc = BeginPaint(window, &ps);
        const int index = state == Clicked ? 1 : 0;
        bool ok = dc && !cancelled;
        for (int i = 0; ok && i < cells; ++i) {
            RECT box{i * side, 0, (i + 1) * side, side};
            ok = SetDCBrushColor(dc, colors[index][i]) != CLR_INVALID
                && FillRect(dc, &box, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
        }
        EndPaint(window, &ps);
        if (!ok) cancelled = true;
        else painted = index;
    }

    static LRESULT CALLBACK proc(HWND window, UINT msg, WPARAM w, LPARAM l) {
        if (msg == WM_NCCREATE) {
            if (GetWindowLongPtrW(window, GWLP_USERDATA)) return FALSE;
            auto data = reinterpret_cast<CREATESTRUCTW*>(l)->lpCreateParams;
            SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(data));
            if (!GetWindowLongPtrW(window, GWLP_USERDATA)) return FALSE;
        }
        auto p = reinterpret_cast<Probe*>(GetWindowLongPtrW(window, GWLP_USERDATA));
        if (!p) return DefWindowProcW(window, msg, w, l);
        switch (msg) {
        case WM_MOUSEACTIVATE: p->cancelled = true; return MA_NOACTIVATEANDEAT;
        case WM_SETCURSOR: return TRUE;
        case WM_DISPLAYCHANGE: case WM_DPICHANGED: case WM_SETFOCUS: case WM_CLOSE:
            p->cancelled = true; return 0;
        case WM_PAINT:
            if (window == p->child) { p->paint(window); return 0; }
            break;
        // A private child implements the standard button protocol without the
        // built-in button's mouse capture or implicit focus transfer.
        case BM_CLICK:
            if (window == p->child && p->state == Armed && !p->cancelled
                    && InSendMessageEx(nullptr) == ISMEX_NOSEND && p->owns(p->popup) && GetParent(window) == p->popup) {
                p->state = Notifying;
                SendMessageW(p->popup, WM_COMMAND, MAKEWPARAM(controlId, BN_CLICKED), reinterpret_cast<LPARAM>(window));
            } else p->cancelled = true;
            return 0;
        case WM_COMMAND:
            if (window == p->popup && p->state == Notifying && !p->cancelled && InSendMessageEx(nullptr) == ISMEX_NOSEND
                    && w == MAKEWPARAM(controlId, BN_CLICKED) && reinterpret_cast<HWND>(l) == p->child) {
                p->state = Clicked;
                if (!InvalidateRect(p->child, nullptr, FALSE)) p->cancelled = true;
            } else p->cancelled = true;
            return 0;
        }
        return DefWindowProcW(window, msg, w, l);
    }

    void open(const RECT& initial) {
        ensure(pcmcp_owned_console_bounds(&screen) == 1 && EqualRect(&initial, &screen), "DISPLAY_CHANGED");
        input = lastInput();
        const DWORD idle = GetTickCount() - input;
        ensure(idle >= 2000 && idle <= 0x7fffffff, "INPUT_BUSY");
        const auto w = static_cast<int64_t>(screen.right) - screen.left;
        const auto h = static_cast<int64_t>(screen.bottom) - screen.top;
        ensure(w >= 4 * outerW && h >= 4 * outerH && w <= 32767 && h <= 32767, "INVALID_BOUNDS");
        const LONG x = screen.left + static_cast<LONG>(w / 4), y = screen.top + static_cast<LONG>(h / 4);
        outer = {x, y, x + outerW, y + outerH};
        target = {x + margin, y + margin, x + margin + width, y + margin + side};
        crop = {target.left - screen.left, target.top - screen.top, target.right - screen.left, target.bottom - screen.top};
        monitor = MonitorFromRect(&screen, MONITOR_DEFAULTTONULL);
        output = captureOutput(target);

        BYTE random[2][cells][3]{};
        ensure(BCryptGenRandom(nullptr, reinterpret_cast<PUCHAR>(random), sizeof(random), BCRYPT_USE_SYSTEM_PREFERRED_RNG) == 0,
               "RNG_FAILED");
        for (int phase = 0; phase < 2; ++phase) for (int i = 0; i < cells; ++i) {
            const auto& r = random[phase][i];
            // Non-overlapping red ranges force every block to change after the click.
            colors[phase][i] = RGB(24 + 144 * phase + (r[0] & 63), 24 + 144 * (i & 1) + (r[1] & 63),
                                   24 + 144 * (i >> 1) + (r[2] & 63));
        }
        guard(false);
        WNDCLASSW wc{};
        wc.lpfnWndProc = proc;
        wc.hInstance = instance;
        wc.hbrBackground = static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH));
        wc.lpszClassName = className;
        atom = RegisterClassW(&wc);
        ensure(atom != 0, "CLASS_FAILED");
        guard(false);
        popup = CreateWindowExW(WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW, className, L"", WS_POPUP | WS_CLIPCHILDREN,
            x, y, outerW, outerH, nullptr, nullptr, instance, this);
        ensure(owns(popup), "WINDOW_FAILED");
        guard(false);
        child = CreateWindowExW(0, className, L"", WS_CHILD | WS_VISIBLE, margin, margin, width, side,
            popup, reinterpret_cast<HMENU>(static_cast<INT_PTR>(controlId)), instance, this);
        ensure(owns(child), "CONTROL_FAILED");
        guard(false);
        ensure(SetWindowPos(popup, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW |
            SWP_NOACTIVATE | SWP_NOOWNERZORDER) != FALSE, "SHOW_FAILED");
    }

    void present(int phase) {
        guard();
        ensure(UpdateWindow(child) && painted == phase && GdiFlush() && SUCCEEDED(DwmFlush()), "PAINT_FAILED");
        guard();
    }

    bool matches(const Frame& frame, int phase) const {
        if (frame.width != width || frame.height != side || frame.pixels.size() != width * side * 4) return false;
        const auto nearChannel = [](int a, int b) { return a - b <= 8 && b - a <= 8; };
        for (int y = 0; y < side; ++y) for (int x = 0; x < width; ++x) {
            const BYTE* pixel = frame.pixels.data() + 4 * (y * width + x);
            const COLORREF expected = colors[phase][x / side];
            if (!nearChannel(pixel[0], GetBValue(expected)) || !nearChannel(pixel[1], GetGValue(expected)) ||
                !nearChannel(pixel[2], GetRValue(expected))) return false;
        }
        return true;
    }

    bool verify(bool wgc, int phase) {
        guard();
        bool matched = false;
        const char* error = nullptr;
        // Keep the HWND owner responsive to synchronous cross-thread messages.
        // All non-atomic window geometry/identity fields stay fixed until join.
        std::thread worker([&, wgc, phase] {
            try {
                PhysicalPixels dpi;
                ensure(dpi.previous != nullptr, "DPI_FAILED");
                const HRESULT hr = RoInitialize(RO_INIT_MULTITHREADED);
                if (FAILED(hr)) { error = "RUNTIME_FAILED"; return; }
                struct Runtime { ~Runtime() { RoUninitialize(); } } runtime;
                guard();
                Frame pixels;
                try {
                    pixels = wgc ? captureWgc(monitor, nullptr, crop, 1000) : captureDxgi(monitor, crop, 1000);
                } catch (const std::runtime_error&) { return; }
                guard();
                matched = matches(pixels, phase);
            } catch (Failure f) { error = f.code; }
              catch (...) { error = "CHECK_FAILED"; }
        });
        HANDLE handle = worker.native_handle();
        for (;;) {
            DWORD result = MsgWaitForMultipleObjectsEx(1, &handle, INFINITE, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
            if (result == WAIT_OBJECT_0) break;
            if (result != WAIT_OBJECT_0 + 1) { cancelled = true; break; }
            MSG msg{};
            for (int i = 0; i < 32 && PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE); ++i) {
                if (msg.message == WM_QUIT || (msg.message >= WM_KEYFIRST && msg.message <= WM_KEYLAST) ||
                    (msg.message >= WM_MOUSEFIRST && msg.message <= WM_MOUSELAST)) cancelled = true;
                else if ((msg.hwnd == popup || msg.hwnd == child) && msg.message != WM_TIMER) DispatchMessageW(&msg);
            }
        }
        worker.join();
        if (error) throw Failure{error};
        guard();
        return matched;
    }
};

const char* run() {
    RECT initial{};
    ensure(pcmcp_owned_console_bounds(&initial) == 1, "NOT_OWNED_CONSOLE");
    ensure(ordinaryToken(), "ORDINARY_TOKEN_REQUIRED");
    PhysicalPixels dpi;
    ensure(dpi.previous != nullptr, "DPI_FAILED");
    Probe p;
    p.open(initial);
    p.present(0);
    const bool wgc = !p.verify(false, 0);
    if (wgc) ensure(p.verify(true, 0), "FIRST_FRAME_FAILED");
    p.guard();
    ensure(p.state == Probe::Initial, "CONTROL_CHANGED");
    p.state = Probe::Armed;
    SendMessageW(p.child, BM_CLICK, 0, 0);
    ensure(p.state == Probe::Clicked && !p.cancelled, "CONTROL_FAILED");
    p.present(1);
    ensure(p.verify(wgc, 1), "SECOND_FRAME_FAILED");
    ensure(p.close(), "CLEANUP_FAILED");
    return wgc ? "wgc" : "dxgi";
}
} // namespace

extern "C" int pcmcp_virtual_check() {
    const char* backend = nullptr;
    const char* error = "CHECK_FAILED";
    try { backend = run(); } catch (Failure f) { error = f.code; } catch (...) {}
    char line[192]{};
    if (backend) std::snprintf(line, sizeof(line), "{\"ok\":true,\"backend\":\"%s\",\"dynamic_pixels\":true,"
        "\"control_verified\":true,\"physical_input\":false}", backend);
    else std::snprintf(line, sizeof(line), "{\"ok\":false,\"error\":\"%s\",\"physical_input\":false}", error);
    return pipeLine(line) && backend ? 0 : 1;
}
