#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <cstdint>
#include <string>
#include <vector>
#include <stdexcept>

// All backends return tightly packed top-down BGRA pixels, never a desktop handle.
struct Frame {
    int width, height;
    std::vector<std::uint8_t> pixels;
};

void check(HRESULT hr, const char* operation);
Frame captureDxgi(HMONITOR monitor, RECT crop, DWORD timeoutMs);
Frame captureWgc(HMONITOR monitor, HWND window, RECT crop, DWORD timeoutMs);
