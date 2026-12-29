#pragma once
#include <windows.h>
#include <string>
#include <vector>

// Only inspect the caller's own session and the requested rectangle.
struct CaptureOutput {
    std::string route;
    std::string identity;
    RECT preferred{};
};
struct VisibleOutput {
    std::wstring name;
    RECT bounds;
    bool primary = false;
    bool independent = false;
    bool remoteAdapter = false;
};

inline bool remoteAdapterId(const std::wstring& id) {
    for (auto prefix : {L"SWD\\REMOTEDISPLAYENUM",L"ROOT\\RDPIDD",L"ROOT\\RDPUDD",L"ROOT\\RDPDD",L"RDPIDD",L"RDPUDD"}) {
        const size_t n = wcslen(prefix);
        if (!_wcsnicmp(id.c_str(),prefix,n) && (id.size()==n || id[n]==L'\\')) return true;
    }
    return false;
}

inline bool virtualAdapterId(const std::wstring& id) {
    for (auto prefix : {L"usbmmIdd",L"Root\\usbmmIdd",L"ROOT\\MttVDD", L"MttVDD", L"SWD\\PcMcpDisplay", L"ROOT\\PC_MCP_VDD"}) {
        const size_t n = wcslen(prefix);
        if (!_wcsnicmp(id.c_str(),prefix,n) && (id.size()==n || id[n]==L'\\')) return true;
    }
    return false;
}

// Machine-wide PnP changes need positive proof that this is an RDP-only
// desktop, not just a failed QueryDisplayConfig or a blank capture.
enum class MonitorOwner { Unknown, Rdp, Temporary, Other };
struct RemoteOutputs {
    unsigned rdp=0, owned=0, other=0, unknown=0;
    void add(MonitorOwner kind) {
        switch(kind) {
            case MonitorOwner::Rdp: ++rdp; break;
            case MonitorOwner::Temporary: ++owned; break;
            case MonitorOwner::Other: ++other; break;
            default: ++unknown;
        }
    }
    bool onlyRemote() const { return rdp && !owned && !other && !unknown; }
    bool ready() const { return owned==1 && !other && !unknown; }
};

// Private helper -> broker -> parent exit protocol. Keep the PnP problem
// distinct from ordinary helper exit codes. Only reconstruct a status when
// its entire high word is known; never guess the value of missing bits.
inline int deviceProblemExit(ULONG problem, ULONG status) {
    if (!problem || problem>255) return 0;
    const auto code=static_cast<int>(problem<<16);
    if ((status & 0xffff0000UL)==0xc0000000UL) return 0x51000000 | code | static_cast<int>(status&0xffff);
    return 0x50000000 | code;
}

// Windows can report NEED_RESTART and then FAILED_ADD for the same device
// during one PnP transition. Do not lose the first actionable diagnosis.
inline int rememberDeviceProblem(int previous,int latest) {
    constexpr int needRestart=14;
    if ((previous>>24==0x50 || previous>>24==0x51) && ((previous>>16)&0xff)==needRestart) return previous;
    return latest ? latest : previous;
}

// Remote is a session attribute, not a monitor type. Use only independent
// outputs enumerated on this desktop. Selection is stable across enumeration order.
inline CaptureOutput chooseOutput(const std::vector<VisibleOutput>& screens, bool remote,
                                   bool topologyKnown, bool defaultTarget) {
    const VisibleOutput* best=nullptr;
    bool other=false;
    for (const auto& screen:screens) {
        if (!screen.independent || screen.remoteAdapter || IsRectEmpty(&screen.bounds)) {
            other=true;
            continue;
        }
        if (!best || (screen.primary && !best->primary) ||
            (screen.primary==best->primary && screen.name < best->name)) best=&screen;
    }
    if (remote && defaultTarget && best) return {"virtual",{},best->bounds};
    if (best) return {other?"mixed":"virtual",{}};
    return {remote?"rdp":topologyKnown?"desktop":"unknown",{}};
}

CaptureOutput captureOutput(const RECT& area);
CaptureOutput defaultDesktopOutput();
bool remoteDesktopSession();
