#include "capture.h"

#include <d3d11_4.h>
#include <roapi.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Graphics.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>

#include <cstdio>
#include <cstring>
#include <memory>
#include <stdexcept>

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "windowsapp.lib")

namespace {
namespace wgc = winrt::Windows::Graphics::Capture;
namespace dx = winrt::Windows::Graphics::DirectX;
using ::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess;

template<class T>
struct CloseOnExit {
    const T& object;
    bool open = true;
    explicit CloseOnExit(const T& value) noexcept : object(value) {}
    void close() {
        if (!open) return;
        open = false;
        object.Close();
    }
    ~CloseOnExit() noexcept {
        try { close(); } catch (...) { /* Preserve the capture error. */ }
    }
};

// The caller's capture scope (and UI Automation) may uninitialize COM between
// requests. Hold a separate, balanced MTA reference until all wrappers are gone.
struct MtaReference {
    MtaReference() { check(RoInitialize(RO_INIT_MULTITHREADED), "RoInitialize(WGC)"); }
    ~MtaReference() { RoUninitialize(); }
    MtaReference(const MtaReference&) = delete;
    MtaReference& operator=(const MtaReference&) = delete;
};

struct WgcResources {
    MtaReference runtime; // Declared first, destroyed last, including on construction failure.
    winrt::com_ptr<ID3D11Device> device;
    winrt::com_ptr<ID3D11DeviceContext> context;
    winrt::com_ptr<IDXGIFactory1> factory;
    dx::Direct3D11::IDirect3DDevice captureDevice{nullptr};

    WgcResources() {
        check(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                                nullptr, 0, D3D11_SDK_VERSION, device.put(), nullptr, context.put()),
              "Create WGC D3D11 device");
        context.as<ID3D11Multithread>()->SetMultithreadProtected(TRUE);
        const auto dxgi = device.as<IDXGIDevice>();
        winrt::com_ptr<IDXGIAdapter> adapter;
        check(dxgi->GetAdapter(adapter.put()), "Get WGC adapter");
        check(adapter->GetParent(__uuidof(IDXGIFactory1), factory.put_void()), "Get WGC factory");
        winrt::com_ptr<::IInspectable> wrapped;
        check(CreateDirect3D11DeviceFromDXGIDevice(dxgi.get(), wrapped.put()), "Wrap WGC DXGI device");
        captureDevice = wrapped.as<dx::Direct3D11::IDirect3DDevice>();
    }

    bool current() const noexcept {
        // WGC uses the default hardware adapter, not the target's output adapter.
        return factory->IsCurrent() && SUCCEEDED(device->GetDeviceRemovedReason());
    }

    ~WgcResources() noexcept {
        try { captureDevice.Close(); } catch (...) { /* Still release the wrapper. */ }
    }
};

// Only the desktop worker opts in and resets on this same thread. One-shot CLI
// and virtual-check threads destroy their devices before leaving captureWgc.
thread_local bool cacheEnabled = false;
thread_local std::unique_ptr<WgcResources> cache;

Frame readPixels(ID3D11Device* device, ID3D11DeviceContext* context,
                 const wgc::Direct3D11CaptureFrame& frame, RECT crop, ULONGLONG start, DWORD timeoutMs) {
    auto surface = frame.Surface();
    if (!surface) throw std::runtime_error("WGC frame has no surface");
    auto access = surface.as<IDirect3DDxgiInterfaceAccess>();
    winrt::com_ptr<ID3D11Texture2D> source;
    check(access->GetInterface(__uuidof(ID3D11Texture2D), source.put_void()),
          "Get WGC frame texture");

    D3D11_TEXTURE2D_DESC desc{};
    source->GetDesc(&desc);
    if (desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM || desc.SampleDesc.Count != 1) {
        throw std::runtime_error("WGC frame texture has an unexpected format");
    }
    if (desc.Width < static_cast<UINT>(crop.right) || desc.Height < static_cast<UINT>(crop.bottom)) {
        throw std::runtime_error("DISPLAY_CHANGED: WGC frame texture is smaller than the crop");
    }

    Frame result{static_cast<int>(crop.right - crop.left), static_cast<int>(crop.bottom - crop.top), {}};
    D3D11_TEXTURE2D_DESC stagingDesc{};
    stagingDesc.Width = static_cast<UINT>(result.width);
    stagingDesc.Height = static_cast<UINT>(result.height);
    stagingDesc.MipLevels = stagingDesc.ArraySize = 1;
    stagingDesc.Format = desc.Format;
    stagingDesc.SampleDesc.Count = 1;
    stagingDesc.Usage = D3D11_USAGE_STAGING;
    stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    winrt::com_ptr<ID3D11Texture2D> staging;
    check(device->CreateTexture2D(&stagingDesc, nullptr, staging.put()), "Create WGC staging texture");
    const D3D11_BOX box{static_cast<UINT>(crop.left), static_cast<UINT>(crop.top), 0,
                        static_cast<UINT>(crop.right), static_cast<UINT>(crop.bottom), 1};
    context->CopySubresourceRegion(staging.get(), 0, 0, 0, 0, source.get(), 0, &box);
    context->Flush();

    const size_t stride = static_cast<size_t>(result.width) * 4;
    result.pixels.resize(stride * result.height);
    D3D11_MAPPED_SUBRESOURCE mapped{};
    // Share the frame wait budget: a stalled readback must not keep a session
    // capturing in the background while the worker waits indefinitely in Map.
    for (;;) {
        const HRESULT hr = context->Map(staging.get(), 0, D3D11_MAP_READ, D3D11_MAP_FLAG_DO_NOT_WAIT, &mapped);
        if (hr != DXGI_ERROR_WAS_STILL_DRAWING) {
            check(hr, "Map WGC staging texture");
            break;
        }
        if (GetTickCount64() - start >= timeoutMs)
            check(DXGI_ERROR_WAIT_TIMEOUT, "Map WGC staging texture");
        Sleep(1);
    }
    if (!mapped.pData || mapped.RowPitch < stride) {
        context->Unmap(staging.get(), 0);
        throw std::runtime_error("WGC returned an empty or invalid pixel buffer");
    }
    const auto* bytes = static_cast<const std::uint8_t*>(mapped.pData);
    for (size_t y = 0; y < stagingDesc.Height; ++y) {
        std::memcpy(result.pixels.data() + y * stride, bytes + y * mapped.RowPitch, stride);
    }
    context->Unmap(staging.get(), 0);
    return result;
}
} // namespace

void enableWgcCache() noexcept { cacheEnabled = true; }

void resetWgcCache() noexcept {
    cacheEnabled = false;
    cache.reset();
}

Frame captureWgc(HMONITOR monitor, HWND window, RECT crop, DWORD timeoutMs) try {
    if ((monitor == nullptr) == (window == nullptr) || timeoutMs == INFINITE) {
        throw std::runtime_error("WGC requires exactly one target and a finite timeout");
    }
    if (!wgc::GraphicsCaptureSession::IsSupported()) {
        throw std::runtime_error("Windows Graphics Capture is not supported on this system");
    }
    auto interop = winrt::get_activation_factory<wgc::GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
    wgc::GraphicsCaptureItem item{nullptr};
    const auto iid = winrt::guid_of<wgc::IGraphicsCaptureItem>();
    if (window) {
        check(interop->CreateForWindow(window, iid, winrt::put_abi(item)), "Create WGC window item");
    } else {
        check(interop->CreateForMonitor(monitor, iid, winrt::put_abi(item)), "Create WGC monitor item");
    }
    if (!item) throw std::runtime_error("WGC returned no capture item");
    const auto size = item.Size();
    if (size.Width <= 0 || size.Height <= 0 ||
        static_cast<std::uint64_t>(size.Width) * size.Height > 64ull * 1024 * 1024) {
        throw std::runtime_error("WGC target is empty or exceeds the 64M pixel limit");
    }
    if (window) crop = {0, 0, size.Width, size.Height};
    if (crop.left < 0 || crop.top < 0 || crop.left >= crop.right || crop.top >= crop.bottom ||
        crop.right > size.Width || crop.bottom > size.Height) {
        throw std::runtime_error("WGC crop is empty or outside the target");
    }

    std::unique_ptr<WgcResources> temporary;
    auto& gpu = cacheEnabled ? cache : temporary;
    if (gpu && !gpu->current()) gpu.reset();
    if (!gpu) gpu = std::make_unique<WgcResources>();

    // A new pool/session and notification event for every request. No queued
    // frames, active captures, target handles or readback textures are cached.
    auto pool = wgc::Direct3D11CaptureFramePool::CreateFreeThreaded(
        gpu->captureDevice, dx::DirectXPixelFormat::B8G8R8A8UIntNormalized, 1, size);
    CloseOnExit closePool(pool);
    auto session = pool.CreateCaptureSession(item);
    CloseOnExit closeSession(session);

    // Revocation need not wait for an in-flight callback. Share only the event,
    // never a stack reference, frame, pool or session, with the worker thread.
    auto ready = std::make_shared<winrt::handle>();
    ready->attach(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    if (!*ready) winrt::throw_last_error();
    auto revoker = pool.FrameArrived(winrt::auto_revoke, [ready](auto const&, auto const&) noexcept {
        SetEvent(ready->get());
    });
    session.StartCapture();
    const ULONGLONG start = GetTickCount64();
    const DWORD wait = WaitForSingleObject(ready->get(), timeoutMs);
    if (wait == WAIT_FAILED) winrt::throw_last_error();
    if (wait != WAIT_OBJECT_0) throw std::runtime_error("Timed out waiting for a WGC frame");
    auto frame = pool.TryGetNextFrame();
    if (!frame) throw std::runtime_error("WGC returned no frame");
    CloseOnExit closeFrame(frame);
    const auto content = frame.ContentSize();
    if (content.Width != size.Width || content.Height != size.Height) {
        throw std::runtime_error("DISPLAY_CHANGED: WGC target size changed during capture");
    }
    Frame result = readPixels(gpu->device.get(), gpu->context.get(), frame, crop, start, timeoutMs);
    // Propagate teardown errors on the success path so even a failed Close
    // invalidates the device instead of silently reusing it on the next call.
    closeFrame.close();
    revoker.revoke();
    closeSession.close();
    closePool.close();
    return result;
} catch (const winrt::hresult_error& error) {
    cache.reset();
    char code[16];
    std::snprintf(code, sizeof(code), "0x%08X", static_cast<unsigned>(error.code().value));
    throw std::runtime_error(std::string("Windows Graphics Capture failed (HRESULT ") + code +
                             "): " + winrt::to_string(error.message()));
} catch (...) {
    cache.reset();
    throw;
}
