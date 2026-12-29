#include "capture.h"
#include "capture_route.h"
#include "pipe_output.h"
#include <dwmapi.h>
#include <wtsapi32.h>
#include <roapi.h>
#include <objidl.h>
#include <gdiplus.h>
#include <wrl/client.h>
#include <algorithm>
#include <charconv>
#include <climits>
#include <cstdio>
#include <cstring>
#include <fcntl.h>
#include <io.h>
#include <memory>
#include <string_view>

#pragma comment(lib, "gdiplus.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "runtimeobject.lib")

void check(HRESULT hr, const char* operation) {
    if (SUCCEEDED(hr)) return;
    char message[160];
    std::snprintf(message, sizeof(message), "%s HRESULT=0x%08X", operation, static_cast<unsigned>(hr));
    throw std::runtime_error(message);
}

namespace {
constexpr size_t pixelLimit = 64ull * 1024 * 1024;
constexpr DWORD timeoutMs = 1400;

void require(bool value, const char* error) {
    if (!value) throw std::runtime_error(error);
}

template<class T> T number(std::string_view text) {
    T value{};
    const auto end = text.data() + text.size();
    const auto result = std::from_chars(text.data(), end, value);
    require(result.ec == std::errc() && result.ptr == end, "INVALID_ARGUMENT");
    return value;
}

size_t byteCount(int width, int height) {
    require(width > 0 && height > 0 && width <= 32767 && height <= 32767 &&
        static_cast<size_t>(width) * height <= pixelLimit, "INVALID_CAPTURE_SIZE");
    return static_cast<size_t>(width) * height * 4;
}

// Only inspect the calling process's own interactive session. No desktop switching.
bool requireDesktop() {
    DWORD id = 0, bytes = 0;
    require(ProcessIdToSessionId(GetCurrentProcessId(), &id) && id, "NO_INTERACTIVE_SESSION");
    LPWSTR raw = nullptr;
    require(WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, id, WTSSessionInfoEx, &raw, &bytes) != FALSE,
            "SESSION_STATE_UNKNOWN");
    const auto info = reinterpret_cast<const WTSINFOEXW*>(raw);
    const bool valid = bytes >= sizeof(WTSINFOEXW) && info->Level == 1;
    const auto state = valid ? info->Data.WTSInfoExLevel1.SessionState : WTSDown;
    const auto flags = valid ? info->Data.WTSInfoExLevel1.SessionFlags : -1;
    WTSFreeMemory(raw);
    require(valid, "SESSION_STATE_UNKNOWN");
    require(state == WTSActive, "SESSION_DISCONNECTED");
    require(flags != WTS_SESSIONSTATE_LOCK, "SESSION_LOCKED");
    require(flags == WTS_SESSIONSTATE_UNLOCK, "SESSION_STATE_UNKNOWN");
    HDESK desktop = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    require(desktop != nullptr, "DESKTOP_UNAVAILABLE");
    wchar_t name[128]{};
    const BOOL named = GetUserObjectInformationW(desktop, UOI_NAME, name, sizeof(name), &bytes);
    CloseDesktop(desktop);
    require(named && !_wcsicmp(name, L"Default"), "DESKTOP_UNAVAILABLE");
    return remoteDesktopSession();
}

struct Monitor { HMONITOR handle; RECT bounds; };
BOOL CALLBACK collectMonitor(HMONITOR h, HDC, LPRECT rect, LPARAM context) {
    auto& monitors = *reinterpret_cast<std::vector<Monitor>*>(context);
    monitors.push_back({h, *rect});
    return TRUE;
}

template<class Capture>
Frame compose(RECT area, const std::vector<Monitor>& monitors, Capture capture) {
    Frame image{area.right - area.left, area.bottom - area.top, {}};
    image.pixels.resize(byteCount(image.width, image.height));
    bool hit = false;
    for (const auto& m : monitors) {
        RECT part{};
        if (!IntersectRect(&part, &area, &m.bounds)) continue;
        hit = true;
        RECT local = part;
        OffsetRect(&local, -m.bounds.left, -m.bounds.top);
        auto tile = capture(m.handle, local);
        require(tile.width == part.right - part.left && tile.height == part.bottom - part.top &&
                tile.pixels.size() == byteCount(tile.width, tile.height), "DISPLAY_CHANGED");
        const auto stride = static_cast<size_t>(tile.width) * 4;
        for (int y = 0; y < tile.height; ++y) {
            const auto dest = (static_cast<size_t>(part.top - area.top + y) * image.width + part.left - area.left) * 4;
            std::memcpy(image.pixels.data() + dest, tile.pixels.data() + y * stride, stride);
        }
    }
    require(hit, "REGION_OUTSIDE_DESKTOP");
    return image;
}

// PrintWindow and GPU calls are bounded by the parent process deadline.
Frame captureGdi(HWND window, RECT bounds, UINT printFlags = PW_RENDERFULLCONTENT) {
    Frame frame{bounds.right - bounds.left, bounds.bottom - bounds.top, {}};
    frame.pixels.resize(byteCount(frame.width, frame.height));
    BITMAPINFO info{};
    info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    info.bmiHeader.biWidth = frame.width;
    info.bmiHeader.biHeight = -frame.height;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    HDC dc = CreateCompatibleDC(nullptr);
    require(dc != nullptr, "CreateCompatibleDC failed");
    void* data = nullptr;
    HBITMAP bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &data, nullptr, 0);
    HGDIOBJ previous = bitmap ? SelectObject(dc, bitmap) : nullptr;
    BOOL ok = FALSE;
    SetLastError(ERROR_SUCCESS);
    if (previous && data) {
        if (window) ok = PrintWindow(window, dc, printFlags);
        else {
            HDC screen = GetDC(nullptr);
            if (screen) {
                ok = BitBlt(dc, 0, 0, frame.width, frame.height, screen, bounds.left, bounds.top, SRCCOPY);
                const auto error = GetLastError();
                ReleaseDC(nullptr, screen);
                SetLastError(error);
            }
        }
    }
    const auto error = GetLastError();
    if (ok) { GdiFlush(); std::memcpy(frame.pixels.data(), data, frame.pixels.size()); }
    if (previous) SelectObject(dc, previous);
    if (bitmap) DeleteObject(bitmap);
    DeleteDC(dc);
    if (!ok) throw std::runtime_error(std::string(window ? "PrintWindow" : "BitBlt") + " Win32=" + std::to_string(error));
    return frame;
}

struct GraphicsRuntime {
    ULONG_PTR token{};
    GraphicsRuntime() {
        check(RoInitialize(RO_INIT_MULTITHREADED), "RoInitialize");
        Gdiplus::GdiplusStartupInput options;
        if (Gdiplus::GdiplusStartup(&token, &options, nullptr) != Gdiplus::Ok) {
            RoUninitialize();
            throw std::runtime_error("GDI+ unavailable");
        }
    }
    ~GraphicsRuntime() { Gdiplus::GdiplusShutdown(token); RoUninitialize(); }
};

bool flatFrame(const Frame& image) {
    const auto& p = image.pixels;
    for (size_t i = 4; i < p.size(); i += 4) {
        if (p[i] != p[0] || p[i+1] != p[1] || p[i+2] != p[2]) return false;
    }
    return true;
}

// An active RDP session can lose its DWM swapchain when the client minimizes.
// Ask visible top-level applications to paint into memory; never activate a
// window, switch desktops, reuse a cached frame, or expose covered pixels.
struct Surface {
    HWND window;
    DWORD pid;
    RECT bounds;
    bool printable;
    bool operator==(const Surface& b) const {
        return window==b.window && pid==b.pid && EqualRect(&bounds,&b.bounds) && printable==b.printable;
    }
};

struct SurfaceList {
    RECT area;
    std::vector<Surface> items;
};

BOOL CALLBACK surfaceWindow(HWND window,LPARAM raw) {
    auto& list=*reinterpret_cast<SurfaceList*>(raw);
    if (!IsWindowVisible(window) || IsIconic(window)) return TRUE;
    RECT bounds{},part{};
    if (!GetWindowRect(window,&bounds)) return FALSE;
    if (!IntersectRect(&part,&bounds,&list.area)) return TRUE;
    DWORD cloaked=0, affinity=0, pid=0;
    const bool known=SUCCEEDED(DwmGetWindowAttribute(window,DWMWA_CLOAKED,&cloaked,sizeof(cloaked)));
    if (known && cloaked) return TRUE;
    if (!GetWindowThreadProcessId(window,&pid) || !pid || list.items.size()>=256) return FALSE;
    // Unknown protection is an occluder, never a reason to inspect underneath.
    const auto styles=GetWindowLongPtrW(window,GWL_EXSTYLE);
    const bool printable=known && !(styles&(WS_EX_TRANSPARENT|WS_EX_NOREDIRECTIONBITMAP)) &&
        GetWindowDisplayAffinity(window,&affinity) && affinity==WDA_NONE;
    try { list.items.push_back({window,pid,bounds,printable}); } catch (...) { return FALSE; }
    return TRUE;
}

std::vector<Surface> surfaceStack(RECT area) {
    SurfaceList list{area,{}};
    require(EnumWindows(surfaceWindow,reinterpret_cast<LPARAM>(&list))!=FALSE,"DISPLAY_CHANGED");
    return list.items;
}

// Validate that every pixel comes from the first visible owner at this point.
// Fail the whole capture on a hole, protected surface, or unpainted window.
template<class Render>
Frame repaint(RECT area,const std::vector<Surface>& stack,Render render) {
    Frame frame{area.right-area.left,area.bottom-area.top,{}};
    const auto bytes=byteCount(frame.width,frame.height);
    require(bytes<=128ull*1024*1024,"REPAINT_LIMIT");
    frame.pixels.resize(bytes);
    std::vector<BYTE> covered(bytes/4);
    auto remaining=covered.size();
    size_t work=0, calls=0;
    for (const auto& surface:stack) {
        if (!remaining) break;
        const auto& r=surface.bounds;
        RECT clip{};
        if (!IntersectRect(&clip,&r,&area)) continue;
        const auto first=static_cast<size_t>(clip.left-area.left);
        const auto span=static_cast<size_t>(clip.right-clip.left);
        bool needed=false;
        for (LONG y=clip.top;y<clip.bottom && !needed;++y) {
            const auto off=static_cast<size_t>(y-area.top)*frame.width+first;
            needed=std::memchr(covered.data()+off,0,span)!=nullptr;
        }
        if (!needed) continue;
        require(surface.printable,"REPAINT_PROTECTED_OR_UNKNOWN");
        const auto w=static_cast<int64_t>(r.right)-r.left, h=static_cast<int64_t>(r.bottom)-r.top;
        require(w>0 && h>0 && w<=32767 && h<=32767 && w*h<=32ll*1024*1024 &&
                ++calls<=24 && (work+=static_cast<size_t>(w*h))<=96ull*1024*1024,"REPAINT_LIMIT");
        const Frame tile=render(surface);
        require(tile.width==w && tile.height==h && tile.pixels.size()==byteCount(tile.width,tile.height),"DISPLAY_CHANGED");
        require(!flatFrame(tile),"REPAINT_EMPTY_SURFACE");
        for (LONG y=clip.top;y<clip.bottom;++y) {
            const auto dst=static_cast<size_t>(y-area.top)*frame.width+first;
            const auto src=static_cast<size_t>(y-r.top)*tile.width+clip.left-r.left;
            for (size_t i=0;i<span;++i) {
                if (covered[dst+i]) continue;
                std::memcpy(frame.pixels.data()+4*(dst+i),tile.pixels.data()+4*(src+i),4);
                covered[dst+i]=1; --remaining;
            }
        }
    }
    require(!remaining && !flatFrame(frame),"REPAINT_INCOMPLETE");
    return frame;
}

Frame repaintDesktop(RECT area) {
    require(requireDesktop(),"SESSION_CHANGED");
    const auto stack=surfaceStack(area);
    const auto start=GetTickCount64();
    auto frame=repaint(area,stack,[&](const Surface& surface) {
        require(GetTickCount64()-start<3200,"REPAINT_TIMEOUT");
        require(requireDesktop() && surfaceStack(area)==stack,"DISPLAY_CHANGED");
        auto tile=captureGdi(surface.window,surface.bounds,0);
        if (flatFrame(tile)) {
            require(requireDesktop() && surfaceStack(area)==stack,"DISPLAY_CHANGED");
            tile=captureGdi(surface.window,surface.bounds,PW_RENDERFULLCONTENT);
        }
        return tile;
    });
    require(requireDesktop() && surfaceStack(area)==stack,"DISPLAY_CHANGED");
    return frame;
}

// Keep the requested GetWindowRect separate from the visible frame that WGC
// may return. Both origins matter even when a move does not change the size.
struct WindowState {
    DWORD thread{};
    bool hasExtended{};
    RECT extended{};
    bool operator==(const WindowState& other) const {
        return thread == other.thread && hasExtended == other.hasExtended &&
               (!hasExtended || EqualRect(&extended, &other.extended));
    }
};

WindowState inspectWindow(HWND window, const RECT& requested, std::string_view identity, bool wgc) {
    WindowState state;
    DWORD pid = 0;
    RECT bounds{};
    state.thread = GetWindowThreadProcessId(window, &pid);
    require(state.thread && pid && std::to_string(pid) == identity &&
            GetWindowRect(window, &bounds) && EqualRect(&requested, &bounds), "DISPLAY_CHANGED");
    require(IsWindowVisible(window) && !IsIconic(window), "WINDOW_NOT_VISIBLE");
    if (wgc) {
        state.hasExtended = SUCCEEDED(DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS,
                                                           &state.extended, sizeof(state.extended)));
    }
    return state;
}

struct ImageEncoding {
    bool jpeg = false;
    ULONG quality = 85;
};

ImageEncoding captureEncoding(int argc, const char* const* argv) {
    if (argc == 10) return {};
    require(argc == 12, "Expected backend x y width height hwnd max_width route identity [format quality]");
    const std::string_view format = argv[10];
    if (format == "png") return {};
    require(format == "jpeg", "INVALID_CAPTURE_FORMAT");
    const auto quality = number<ULONG>(argv[11]);
    require(quality >= 1 && quality <= 100, "INVALID_CAPTURE_QUALITY");
    return {true, quality};
}

std::vector<BYTE> encodeImage(Frame& image, int width, int height, ImageEncoding encoding) {
    using namespace Gdiplus;
    Bitmap original(image.width, image.height, image.width * 4, PixelFormat32bppRGB, image.pixels.data());
    require(original.GetLastStatus() == Ok, "Invalid source bitmap");
    std::unique_ptr<Bitmap> scaled;
    if (width != image.width) {
        scaled = std::make_unique<Bitmap>(width, height, PixelFormat32bppRGB);
        Graphics g(scaled.get());
        g.SetInterpolationMode(InterpolationModeHighQualityBicubic);
        require(g.DrawImage(&original, 0, 0, width, height) == Ok, "Image resize failed");
    }
    Microsoft::WRL::ComPtr<IStream> output;
    check(CreateStreamOnHGlobal(nullptr, TRUE, output.GetAddressOf()), "Image stream");
    const CLSID pngCodec{0x557cf406,0x1a04,0x11d3,{0x9a,0x73,0,0,0xf8,0x1e,0xf3,0x2e}};
    const CLSID jpegCodec{0x557cf401,0x1a04,0x11d3,{0x9a,0x73,0,0,0xf8,0x1e,0xf3,0x2e}};
    EncoderParameters params{};
    params.Count = 1;
    params.Parameter[0] = {EncoderQuality, 1, EncoderParameterValueTypeLong, &encoding.quality};
    auto* bitmap = scaled ? scaled.get() : &original;
    require(bitmap->Save(output.Get(), encoding.jpeg ? &jpegCodec : &pngCodec, encoding.jpeg ? &params : nullptr) == Ok,
            encoding.jpeg ? "JPEG encoding failed" : "PNG encoding failed");
    STATSTG st{};
    check(output->Stat(&st, STATFLAG_NONAME), "Image size");
    require(st.cbSize.QuadPart && st.cbSize.QuadPart <= 64ull * 1024 * 1024,
            encoding.jpeg ? "JPEG_TOO_LARGE: reduce max_width" : "PNG_TOO_LARGE: reduce max_width");
    std::vector<BYTE> bytes(st.cbSize.LowPart);
    check(output->Seek({}, STREAM_SEEK_SET, nullptr), "Image seek");
    ULONG count = 0;
    check(output->Read(bytes.data(), st.cbSize.LowPart, &count), "Image read");
    require(count == bytes.size(), "Incomplete image");
    return bytes;
}

void testEncoders() {
    using namespace Gdiplus;
    Frame blocks{64, 32, std::vector<BYTE>(byteCount(64, 32))};
    for (size_t i = 0; i < blocks.pixels.size() / 4; ++i)
        blocks.pixels[4 * i + (i % 64 < 32 ? 2 : 0)] = 255; // red on the left, blue on the right
    for (const bool jpeg : {false, true}) {
        const auto bytes = encodeImage(blocks, 32, 16, {jpeg});
        Microsoft::WRL::ComPtr<IStream> stream;
        check(CreateStreamOnHGlobal(nullptr, TRUE, stream.GetAddressOf()), "Test stream");
        check(stream->Write(bytes.data(), static_cast<ULONG>(bytes.size()), nullptr), "Test write");
        check(stream->Seek({}, STREAM_SEEK_SET, nullptr), "Test seek");
        Bitmap decoded(stream.Get());
        GUID format{};
        Color left, right;
        require(decoded.GetLastStatus() == Ok && decoded.GetRawFormat(&format) == Ok &&
                format == (jpeg ? ImageFormatJPEG : ImageFormatPNG) &&
                decoded.GetWidth() == 32 && decoded.GetHeight() == 16 &&
                decoded.GetPixel(8, 8, &left) == Ok && decoded.GetPixel(24, 8, &right) == Ok &&
                left.GetR() > 240 && left.GetB() < 15 && right.GetB() > 240 && right.GetR() < 15,
                jpeg ? "JPEG test failed" : "PNG test failed");
    }
}

void selfTest() {
    const RECT crop{-1,0,3,2};
    const Surface top{nullptr,1,{0,0,2,2},true}, back{nullptr,2,{-2,0,4,2},true};
    const Surface blocked{nullptr,3,{1,0,2,1},false};
    auto draw=[](const Surface& s){
        Frame f{s.bounds.right-s.bounds.left,s.bounds.bottom-s.bounds.top,{}};
        f.pixels.resize(byteCount(f.width,f.height));
        for (int i=0;i<f.width*f.height;++i) f.pixels[4*i]=static_cast<BYTE>(s.pid*50+i);
        return f;
    };
    auto layer=repaint(crop,{top,blocked,back},draw);
    require(layer.width==4 && layer.height==2 && layer.pixels[0]==101 && layer.pixels[4]==50 &&
        layer.pixels[8]==51 && layer.pixels[12]==104 && layer.pixels[24]==53,"Repaint crop/occlusion failed");
    for (const auto& stack:{std::vector<Surface>{blocked,back},std::vector<Surface>{top}}) {
        bool refused=false;
        try {repaint(crop,stack,draw);} catch(const std::runtime_error&) {refused=true;}
        require(refused,"Repaint exposed protected or incomplete area");
    }
    const std::vector<Monitor> displays{{nullptr, {-20, 0, 0, 20}}, {nullptr, {0, 0, 20, 20}}};
    auto test = compose({-4, 1, 5, 11}, displays, [](HMONITOR, RECT local) {
        int w = local.right - local.left, h = local.bottom - local.top;
        return Frame{w, h, std::vector<BYTE>(byteCount(w, h), local.left ? 33 : 134)};
    });
    require(test.width == 9 && test.height == 10 && test.pixels[12] == 33 && test.pixels[16] == 134 && !flatFrame(test), "compose test failed");
    testEncoders();
    pipeLine("Native capture self-test OK (synthetic pixels only)");
}
} // namespace

extern "C" int pcmcp_capture(int argc, const char* const* argv) try {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    GraphicsRuntime runtime;
    if (argc == 2 && std::string_view(argv[1]) == "--self-test") { selfTest(); return 0; }
    const auto encoding = captureEncoding(argc, argv);
    const std::string mode = argv[1];
    LONG x = number<LONG>(argv[2]), y = number<LONG>(argv[3]);
    const int w = number<int>(argv[4]), h = number<int>(argv[5]);
    HWND window = reinterpret_cast<HWND>(number<uintptr_t>(argv[6]));
    const int limit = number<int>(argv[7]);
    byteCount(w,h);
    require(x <= LONG_MAX - w && y <= LONG_MAX - h && limit >= 0, "INVALID_CAPTURE_BOUNDS");
    const bool remote = requireDesktop();
    const RECT requested{x,y,x+w,y+h};
    RECT area = requested;
    WindowState initial;
    auto validateTarget = [&]() {
        if (window) {
            require(inspectWindow(window, requested, argv[9], mode == "wgc") == initial, "DISPLAY_CHANGED");
        } else {
            const auto now=captureOutput(area);
            require(!now.identity.empty() && now.route==argv[8] && now.identity==argv[9],"DISPLAY_CHANGED");
        }
    };
    Frame image{};
    if (window) {
        require(std::string_view(argv[8]) == "window", "DISPLAY_CHANGED");
        require(mode == "printwindow" || mode == "wgc", "INVALID_WINDOW_BACKEND");
        initial = inspectWindow(window, requested, argv[9], mode == "wgc");
        try {
            if (mode == "printwindow") {
                image = captureGdi(window, requested);
                // DWM can supply a uniform surface for an off-screen window even
                // when its non-composited WM_PRINT handler can draw real content.
                if (flatFrame(image)) {
                    require(requireDesktop()==remote,"SESSION_CHANGED");
                    validateTarget();
                    image = captureGdi(window, requested, 0);
                }
            } else {
                image = captureWgc(nullptr, window, {}, timeoutMs);
            }
        } catch (...) {
            // A failed backend must not trigger a retry against a changed window.
            validateTarget();
            throw;
        }
        validateTarget();
        const auto& ext = initial.extended;
        if (initial.hasExtended && static_cast<int64_t>(ext.right) - ext.left == image.width &&
            static_cast<int64_t>(ext.bottom) - ext.top == image.height) {
            area = ext;
        } else {
            require(image.width == w && image.height == h, "DISPLAY_CHANGED");
        }
    } else {
        validateTarget();
        require(MonitorFromRect(&area, MONITOR_DEFAULTTONULL) != nullptr, "REGION_OUTSIDE_DESKTOP");
        if (mode == "repaint") {
            require(remote && std::string_view(argv[8])=="rdp","INVALID_MONITOR_BACKEND");
            image=repaintDesktop(area);
        } else if (mode == "gdi") image = captureGdi(nullptr, area);
        else {
            require(mode == "dxgi" || mode == "wgc", "INVALID_MONITOR_BACKEND");
            std::vector<Monitor> monitors;
            require(EnumDisplayMonitors(nullptr, nullptr, collectMonitor, reinterpret_cast<LPARAM>(&monitors)) != FALSE, "NO_DISPLAY");
            image = compose(area, monitors, [&](HMONITOR m, RECT crop) {
                return mode == "dxgi" ? captureDxgi(m, crop, timeoutMs) : captureWgc(m, nullptr, crop, timeoutMs);
            });
        }
    }
    const bool flat = flatFrame(image);
    const int width = limit ? std::min(limit, image.width) : image.width;
    const int height = std::max(1, static_cast<int>(image.height * (double(width) / image.width) + 0.5));
    const auto bytes = encodeImage(image, width, height, encoding);
    require(requireDesktop()==remote,"SESSION_CHANGED");
    validateTarget();
    char header[128]{};
    std::snprintf(header, sizeof(header), "%ld %ld %d %d %d %d %d %d", area.left, area.top, image.width, image.height, width, height, flat, remote);
    require(pipeLine(header) && pipeOutput(bytes.data(), bytes.size()), "Image output failed");
    return 0;
} catch (const std::exception& error) {
    pipeLine(error.what(), STD_ERROR_HANDLE);
    return 1;
}
