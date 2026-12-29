#pragma once
#include <windows.h>
#include <algorithm>
#include <cstring>
#include <vector>

// The request thread in --desktop-worker uses a bounded reply buffer rather
// than letting a plugin or helper write an unframed reply into the IPC stream.
struct DesktopReply {
    std::vector<unsigned char> out, err;
    bool overflow=false;
};
inline thread_local DesktopReply* currentDesktopReply=nullptr;

// A GUI-subsystem executable has no guaranteed CRT stdout/stderr. The only
// output channels for these workers are the handles inherited from the broker.
inline bool pipeOutput(const void* data, size_t size, DWORD channel = STD_OUTPUT_HANDLE) {
    if(currentDesktopReply) {
        auto& r=*currentDesktopReply;
        auto& dst=channel==STD_OUTPUT_HANDLE?r.out:r.err;
        const size_t limit=channel==STD_OUTPUT_HANDLE?96u*1024*1024:65536;
        if(size>limit-dst.size()) { r.overflow=true;return false; }
        auto bytes=static_cast<const unsigned char*>(data);
        if(size) dst.insert(dst.end(),bytes,bytes+size);
        return true;
    }
    const auto h = GetStdHandle(channel);
    if (!h || h == INVALID_HANDLE_VALUE) return false;
    auto bytes = static_cast<const unsigned char*>(data);
    while (size) {
        DWORD count = 0;
        if (!WriteFile(h, bytes, static_cast<DWORD>(std::min<size_t>(size, 65536)), &count, nullptr) || !count) return false;
        bytes += count;
        size -= count;
    }
    return true;
}
inline bool pipeLine(const char* msg, DWORD channel = STD_OUTPUT_HANDLE) {
    return pipeOutput(msg, std::strlen(msg), channel) && pipeOutput("\n", 1, channel);
}
