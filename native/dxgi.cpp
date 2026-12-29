#include "capture.h"

#include <d3d11.h>
#include <dxgi1_2.h>
#include <wrl/client.h>

#include <cstddef>
#include <cstring>
#include <memory>
#include <stdexcept>

#pragma comment(lib, "d3d11.lib")
#pragma comment(lib, "dxgi.lib")

namespace {
using Microsoft::WRL::ComPtr;

struct Target {
    ComPtr<IDXGIAdapter1> adapter;
    ComPtr<IDXGIOutput1> output;
};

Target findTarget(IDXGIFactory1* factory, HMONITOR monitor) {
    for (UINT i = 0; ; ++i) {
        ComPtr<IDXGIAdapter1> adapter;
        HRESULT hr = factory->EnumAdapters1(i, adapter.GetAddressOf());
        if (hr == DXGI_ERROR_NOT_FOUND) break;
        check(hr, "EnumAdapters1");
        for (UINT j = 0; ; ++j) {
            ComPtr<IDXGIOutput> output;
            hr = adapter->EnumOutputs(j, output.GetAddressOf());
            if (hr == DXGI_ERROR_NOT_FOUND) break;
            check(hr, "EnumOutputs");
            DXGI_OUTPUT_DESC desc{};
            check(output->GetDesc(&desc), "IDXGIOutput::GetDesc");
            if (!desc.AttachedToDesktop || desc.Monitor != monitor) continue;
            if (desc.Rotation != DXGI_MODE_ROTATION_IDENTITY)
                throw std::runtime_error("DXGI: unsupported monitor rotation");
            ComPtr<IDXGIOutput1> target;
            check(output.As(&target), "QueryInterface(IDXGIOutput1)");
            return {adapter, target};
        }
    }
    throw std::runtime_error("DXGI: requested monitor not found on an attached output");
}

// One device and at most one scrubbed staging allocation per worker thread.
// Never retain an output, duplication, frame or HMONITOR across requests.
struct DxgiResources {
    ComPtr<IDXGIFactory1> factory;
    LUID adapterId{};
    ComPtr<ID3D11Device> device;
    ComPtr<ID3D11DeviceContext> context;
    ComPtr<ID3D11Texture2D> staging;

    void dropDevice() noexcept {
        staging.Reset();
        context.Reset();
        device.Reset();
    }

    ComPtr<IDXGIOutput1> selectOutput(HMONITOR monitor) {
        if (!factory || !factory->IsCurrent()) {
            dropDevice();
            factory.Reset();
            check(CreateDXGIFactory1(IID_PPV_ARGS(factory.GetAddressOf())), "CreateDXGIFactory1");
        }
        const Target target = findTarget(factory.Get(), monitor);
        DXGI_ADAPTER_DESC1 desc{};
        check(target.adapter->GetDesc1(&desc), "IDXGIAdapter1::GetDesc1");
        if (!device || adapterId.LowPart != desc.AdapterLuid.LowPart ||
            adapterId.HighPart != desc.AdapterLuid.HighPart || FAILED(device->GetDeviceRemovedReason())) {
            dropDevice();
            check(D3D11CreateDevice(target.adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                                    D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
                                    device.GetAddressOf(), nullptr, context.GetAddressOf()),
                  "D3D11CreateDevice");
            adapterId = desc.AdapterLuid;
        }
        return target.output;
    }
};

thread_local bool cacheEnabled = false;
thread_local std::unique_ptr<DxgiResources> cache;

// Arm only after AcquireNextFrame succeeds. A failed ReleaseFrame must not be retried.
struct FrameLease {
    IDXGIOutputDuplication* duplication;
    ~FrameLease() { if (duplication) duplication->ReleaseFrame(); }
    HRESULT release() {
        auto* held = duplication;
        duplication = nullptr;
        return held->ReleaseFrame();
    }
};

struct MappedTexture {
    ID3D11DeviceContext* context;
    ID3D11Texture2D* texture;
    ~MappedTexture() { context->Unmap(texture, 0); }
};
} // namespace

void enableDxgiCache() noexcept { cacheEnabled = true; }

void resetDxgiCache() noexcept {
    cacheEnabled = false;
    cache.reset();
}

Frame captureDxgi(HMONITOR monitor, RECT crop, DWORD timeoutMs) try {
    if (!monitor || timeoutMs == INFINITE || crop.left < 0 || crop.top < 0 ||
        crop.right <= crop.left || crop.bottom <= crop.top)
        throw std::runtime_error("DXGI: invalid monitor, local crop or timeout");

    DxgiResources temporary;
    if (cacheEnabled && !cache) cache = std::make_unique<DxgiResources>();
    auto& gpu = cacheEnabled ? *cache : temporary;
    const auto output = gpu.selectOutput(monitor);
    const auto& device = gpu.device;
    const auto& context = gpu.context;
    // Recreate duplication even on an unchanged desktop: a persistent one can
    // return a queued update or wait for a change that never arrives.
    ComPtr<IDXGIOutputDuplication> duplication;
    check(output->DuplicateOutput(device.Get(), duplication.GetAddressOf()), "DuplicateOutput");
    DXGI_OUTDUPL_DESC desc{};
    duplication->GetDesc(&desc);
    if (desc.Rotation != DXGI_MODE_ROTATION_IDENTITY ||
        desc.ModeDesc.Format != DXGI_FORMAT_B8G8R8A8_UNORM)
        throw std::runtime_error("DXGI: unsupported duplication rotation or pixel format");
    if (static_cast<UINT>(crop.right) > desc.ModeDesc.Width ||
        static_cast<UINT>(crop.bottom) > desc.ModeDesc.Height)
        throw std::runtime_error("DXGI: crop outside requested output");

    D3D11_TEXTURE2D_DESC stagingDesc{};
    stagingDesc.Width = static_cast<UINT>(crop.right - crop.left);
    stagingDesc.Height = static_cast<UINT>(crop.bottom - crop.top);
    stagingDesc.MipLevels = stagingDesc.ArraySize = stagingDesc.SampleDesc.Count = 1;
    stagingDesc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
    stagingDesc.Usage = D3D11_USAGE_STAGING;
    stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    if (cacheEnabled) stagingDesc.CPUAccessFlags |= D3D11_CPU_ACCESS_WRITE;
    auto& staging = gpu.staging;
    if (staging) {
        D3D11_TEXTURE2D_DESC previous{};
        staging->GetDesc(&previous);
        if (previous.Width != stagingDesc.Width || previous.Height != stagingDesc.Height ||
            previous.Format != stagingDesc.Format) staging.Reset();
    }
    if (!staging) {
        check(device->CreateTexture2D(&stagingDesc, nullptr, staging.GetAddressOf()),
              "CreateTexture2D(DXGI staging)");
    }

    DXGI_OUTDUPL_FRAME_INFO info{};
    ComPtr<IDXGIResource> resource;
    const ULONGLONG start = GetTickCount64();
    // DXGI can wake for a pointer-only update, even on a brand-new
    // duplication. It is not a desktop frame. Don't stitch an empty tile
    // into a valid second monitor and then call the composite non-uniform.
    for (;;) {
        const auto elapsed=GetTickCount64()-start;
        if(elapsed>=timeoutMs)throw std::runtime_error("DXGI_NO_DESKTOP_FRAME");
        check(duplication->AcquireNextFrame(timeoutMs-static_cast<DWORD>(elapsed), &info, resource.GetAddressOf()), "AcquireNextFrame");
        if(info.LastPresentTime.QuadPart!=0)break;
        resource.Reset();
        check(duplication->ReleaseFrame(),"ReleaseFrame(pointer only)");
    }
    FrameLease lease{duplication.Get()};
    ComPtr<ID3D11Texture2D> source;
    check(resource.As(&source), "QueryInterface(ID3D11Texture2D)");
    D3D11_TEXTURE2D_DESC src{};
    source->GetDesc(&src);
    if (src.Width != desc.ModeDesc.Width || src.Height != desc.ModeDesc.Height ||
        src.Format != stagingDesc.Format || src.SampleDesc.Count != 1)
        throw std::runtime_error("DXGI: unexpected desktop texture dimensions or format");

    // Copy only the requested pixels, retaining any OS-masked protected content as-is.
    const D3D11_BOX box{static_cast<UINT>(crop.left), static_cast<UINT>(crop.top), 0,
                       static_cast<UINT>(crop.right), static_cast<UINT>(crop.bottom), 1};
    context->CopySubresourceRegion(staging.Get(), 0, 0, 0, 0, source.Get(), 0, &box);
    context->Flush();
    check(lease.release(), "ReleaseFrame");

    // Don't let a stalled GPU turn the readback into an unbounded blocking Map.
    D3D11_MAPPED_SUBRESOURCE mapped{};
    for (;;) {
        const HRESULT hr = context->Map(staging.Get(), 0, cacheEnabled ? D3D11_MAP_READ_WRITE : D3D11_MAP_READ,
                                        D3D11_MAP_FLAG_DO_NOT_WAIT, &mapped);
        if (hr != DXGI_ERROR_WAS_STILL_DRAWING) {
            check(hr, "Map(DXGI staging)");
            break;
        }
        if (GetTickCount64() - start >= timeoutMs)
            check(DXGI_ERROR_WAIT_TIMEOUT, "Map(DXGI staging)");
        Sleep(1);
    }
    MappedTexture unmap{context.Get(), staging.Get()};
    const std::size_t rowBytes = static_cast<std::size_t>(stagingDesc.Width) * 4;
    if (!mapped.pData || mapped.RowPitch < rowBytes)
        throw std::runtime_error("DXGI: invalid staging texture row pitch");
    Frame result{static_cast<int>(stagingDesc.Width), static_cast<int>(stagingDesc.Height), {}};
    result.pixels.resize(rowBytes * stagingDesc.Height);
    auto* data = static_cast<std::uint8_t*>(mapped.pData);
    for (std::size_t y = 0; y < stagingDesc.Height; ++y) {
        auto* row = data + y * mapped.RowPitch;
        std::memcpy(result.pixels.data() + y * rowBytes, row, rowBytes);
        if (cacheEnabled) SecureZeroMemory(row, rowBytes);
    }
    return result;
} catch (...) {
    // Includes timeouts, access loss and failures before the staging scrub.
    cache.reset();
    throw;
}
