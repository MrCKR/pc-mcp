// The fixed, root-enumerated PnP display is installed once, not leased to
// the RDP desktop, a user process or the lifetime of a capture request.
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include "pipe_output.h"
#include "capture_route.h"
#include <shellapi.h>
#include <shlobj.h>
#include <wtsapi32.h>
#include <cfgmgr32.h>
#include <setupapi.h>
#include <newdev.h>
#include <initguid.h>
#include <devpkey.h>
#include <devguid.h>
#include <bcrypt.h>
#include <wintrust.h>
#include <softpub.h>
#include <cstdio>
#include <string>
#include <vector>
#include <set>
#include <algorithm>

#pragma comment(lib,"newdev.lib")
#pragma comment(lib,"cfgmgr32.lib")
#pragma comment(lib,"setupapi.lib")
#pragma comment(lib,"wtsapi32.lib")
#pragma comment(lib,"user32.lib")
#pragma comment(lib,"shell32.lib")
#pragma comment(lib,"bcrypt.lib")
#pragma comment(lib,"wintrust.lib")

bool remoteDesktopSession() {
    // SM_REMOTESESSION alone can be false when RDP is accelerated by a GPU.
    LPWSTR raw = nullptr;
    DWORD size = 0;
    bool remote = GetSystemMetrics(SM_REMOTESESSION) != 0;
    if (WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE,WTS_CURRENT_SESSION,
            WTSClientProtocolType,&raw,&size)) {
        if (size >= sizeof(USHORT)) remote = remote || *reinterpret_cast<USHORT*>(raw) != 0;
        WTSFreeMemory(raw);
    }
    return remote;
}

namespace {
enum Code { Ok, BadRequest, WrongSession, MissingDriver, AdapterBusy, Permission, CreateFailed,
            NoOutput, ModeFailed, ParentClosed, IdentityMismatch, NotRemoved, NoConsent,
            BadPayload, UntrustedPackage, PackagePathError, StageFailed, StageUnknown, RestartPending, StageLocked,
             OutputRestored, TopologyUnknown, ConsentTimeout, RemoteNotVisible, RemoteUnsafe,
             UnsupportedDisplay, LegacyDisplay, InterfaceUnavailable, AddMonitorFailed,
             MonitorTimeout, MonitorFault, OperationPending };
struct Handle {
    HANDLE value = nullptr;
    explicit Handle(HANDLE h) : value(h) {}
    Handle(const Handle&) = delete;
    ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};
constexpr wchar_t hwid[] = L"usbmmIdd\0";
constexpr wchar_t ownInstance[] = L"ROOT\\PC_MCP_VDD\\0000";

// Match the support floor of RustDesk's Windows virtual-display feature.
bool displaySupported() {
#ifdef _M_X64
    using Version = LONG (WINAPI*)(OSVERSIONINFOW*);
    const auto lib=GetModuleHandleW(L"ntdll.dll");
    auto proc=lib?GetProcAddress(lib,"RtlGetVersion"):nullptr;
    Version version=nullptr;
    static_assert(sizeof(proc)==sizeof(version));
    memcpy(&version,&proc,sizeof(proc));
    OSVERSIONINFOW os{};os.dwOSVersionInfoSize=sizeof(os);
    return version && version(&os)==0 && os.dwMajorVersion>=10 && os.dwBuildNumber>=19041;
#else
    return false;
#endif
}

struct Session {
    DWORD id = 0, console = WTSGetActiveConsoleSessionId();
    bool known = false, active = false, unlocked = false, remote = remoteDesktopSession();
    Session() {
        if (!ProcessIdToSessionId(GetCurrentProcessId(), &id) || !id) return;
        LPWSTR raw = nullptr;
        DWORD bytes = 0;
        if (WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, id, WTSSessionInfoEx, &raw, &bytes)) {
            auto p = reinterpret_cast<WTSINFOEXW*>(raw);
            if (bytes >= sizeof(*p) && p->Level == 1) {
                known = true;
                active = p->Data.WTSInfoExLevel1.SessionState == WTSActive;
                unlocked = p->Data.WTSInfoExLevel1.SessionFlags == WTS_SESSIONSTATE_UNLOCK;
            }
            WTSFreeMemory(raw);
        }
    }
    bool allowed() const { return id != 0 && active && unlocked && !remote && id == console; }
};

// SM_CMONITORS can count a fallback desktop even when no target is available.
// A failed topology query is NOT proof of a headless desktop.
bool activePaths(std::vector<DISPLAYCONFIG_PATH_INFO>& paths) {
    for (int attempt = 0; attempt < 3; ++attempt) {
        UINT32 count = 0, modes = 0;
        if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &count, &modes) != ERROR_SUCCESS) return false;
        paths.resize(std::max<UINT32>(count,1));
        std::vector<DISPLAYCONFIG_MODE_INFO> details(std::max<UINT32>(modes,1));
        count = static_cast<UINT32>(paths.size());
        modes = static_cast<UINT32>(details.size());
        const auto rc = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS,&count,paths.data(),&modes,details.data(),nullptr);
        if (rc == ERROR_INSUFFICIENT_BUFFER) continue;
        if (rc != ERROR_SUCCESS) return false;
        paths.resize(count);
        return true;
    }
    return false;
}

bool defaultInput() {
    HDESK desk = OpenInputDesktop(0,FALSE,DESKTOP_READOBJECTS);
    if (!desk) return false;
    wchar_t name[128]{};
    DWORD size = 0;
    const auto ok = GetUserObjectInformationW(desk,UOI_NAME,name,sizeof(name),&size);
    CloseDesktop(desk);
    if (!ok || _wcsicmp(name,L"Default")) return false;
    return GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()),UOI_NAME,name,sizeof(name),&size)
        && !_wcsicmp(name,L"Default");
}

int outputCount(const Session& session) {
    if (!session.allowed() || !defaultInput()) return -1;
    std::vector<DISPLAYCONFIG_PATH_INFO> paths;
    if (!activePaths(paths)) return -1;
    return static_cast<int>(std::count_if(paths.begin(),paths.end(),[](const auto& path) {
        return (path.flags & DISPLAYCONFIG_PATH_ACTIVE) && path.targetInfo.targetAvailable;
    }));
}

// A session id matching the console alone is insufficient: require the
// logged-in local desktop and no active remote connection anywhere on the PC.
bool localConsole(const Session& s) {
    if (!s.allowed() || !defaultInput()) return false;
    LPWSTR raw=nullptr;DWORD bytes=0;
    if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE,s.id,WTSClientProtocolType,&raw,&bytes)) return false;
    const bool local=raw && bytes>=sizeof(USHORT) && *reinterpret_cast<USHORT*>(raw)==0;
    WTSFreeMemory(raw);
    if (!local) return false;
    PWTS_SESSION_INFOW entries=nullptr;DWORD count=0;
    if (!WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE,0,1,&entries,&count)) return false;
    bool found=false, other=false;
    for (DWORD i=0;i<count;++i) {
        const auto& row=entries[i];
        if (row.SessionId==s.id) found=row.State==WTSActive;
        else if (row.SessionId && (row.State==WTSActive || row.State==WTSShadow)) other=true;
    }
    WTSFreeMemory(entries);
    return found && !other;
}

const char* consoleLogin(DWORD console) {
    LPWSTR raw=nullptr;DWORD bytes=0;
    if (!console || console==0xffffffff || !WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE,console,WTSUserName,&raw,&bytes)) return "unknown";
    const auto state=raw && bytes>=sizeof(wchar_t) ? (raw[0]?"occupied":"empty") : "unknown";
    WTSFreeMemory(raw);
    return state;
}

struct Payload { PCWSTR name; DWORD size; const char* sha; };
constexpr Payload package[] = {
    {L"usbmmIdd.inf",5522,"A8750CA15A86742F3012886C9932BB974158CD2D9779CF891C730D976A47726A"},
    {L"usbmmidd.cat",11341,"470149C4CF9970BA59070AA7C9409C9F63A15727DE99BAB53E7E51F55310779F"},
    {L"x64\\usbmmIdd.dll",71616,"DC135D675127113915A7E5AA9FE57C84EDAD6BE41D0890B265EF124AB26EA9E3"},
    {L"License.txt",999,"44C73FC4110979899DBB5054662DE581F7D4350939F19BB2D50574F613314BA2"},
};
// No legacy payload is shipped. Only the old OEM INF fingerprints are used
// to identify an existing marked node for status and explicit removal.
constexpr Payload legacyInf[] = {
    {L"MttVDD.inf", 4132, "2CB2BBF71A3174BC37E5E12BE245EB8B767B6B3AAC0AB2B36DA55CCC61F943B9"},
    {L"MttVDD.inf",4132,"550D211FE481E74DFE3F9D724ED78BE48B3A9113405965D683D9373E8D672F5D"},
};

bool matchesFile(HANDLE file, const Payload& expected) {
    LARGE_INTEGER length{};
    if (!GetFileSizeEx(file, &length) || length.QuadPart != expected.size) return false;
    std::vector<BYTE> bytes(expected.size);
    DWORD size = 0;
    if (!ReadFile(file, bytes.data(), expected.size, &size, nullptr) || size != expected.size) return false;
    BYTE hash[32]{};
    if (BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0, bytes.data(), size, hash, sizeof(hash)) != 0) return false;
    char digest[65]{};
    for (int i = 0; i < 32; ++i) std::snprintf(digest + 2*i, 3, "%02X", hash[i]);
    return !strcmp(digest, expected.sha);
}

// Windows verifies the catalog at staging time. Never accept a caller-supplied path.
std::wstring stagedDriver(const Payload* expected=package) {
    wchar_t root[MAX_PATH]{};
    if (!GetWindowsDirectoryW(root, MAX_PATH)) return {};
    const auto base = std::wstring(root) + L"\\INF\\";
    WIN32_FIND_DATAW item{};
    HANDLE search = FindFirstFileW((base + L"oem*.inf").c_str(), &item);
    if (search == INVALID_HANDLE_VALUE) return {};
    std::wstring match;
    do {
        if (item.nFileSizeHigh || item.nFileSizeLow != expected[0].size) continue;
        Handle file(CreateFileW((base + item.cFileName).c_str(), GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_DELETE | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr));
        if (file.value == INVALID_HANDLE_VALUE) continue;
        if (matchesFile(file.value, expected[0])) {
            match = item.cFileName;
            break;
        }
    } while (FindNextFileW(search, &item));
    FindClose(search);
    return match;
}

bool trustedSignature(const std::wstring& path) {
    WINTRUST_FILE_INFO file{};
    file.cbStruct = sizeof(file);
    file.pcwszFilePath = path.c_str();
    WINTRUST_DATA trust{};
    trust.cbStruct = sizeof(trust);
    trust.dwUIChoice = WTD_UI_NONE;
    trust.dwUnionChoice = WTD_CHOICE_FILE;
    trust.pFile = &file;
    trust.dwStateAction = WTD_STATEACTION_VERIFY;
    trust.dwProvFlags = WTD_CACHE_ONLY_URL_RETRIEVAL;
    GUID action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    const LONG result = WinVerifyTrust(nullptr, &action, &trust);
    trust.dwStateAction = WTD_STATEACTION_CLOSE;
    WinVerifyTrust(nullptr, &action, &trust);
    return result == ERROR_SUCCESS;
}

// The elevated installer extracts and validates its own embedded package.
// Pin both directories and all four files until PnPUtil exits.
struct PackageFiles {
    std::wstring dir;
    HANDLE folder = INVALID_HANDLE_VALUE;
    HANDLE archFolder=INVALID_HANDLE_VALUE;
    struct Item { std::wstring path; HANDLE pin = INVALID_HANDLE_VALUE; } items[_countof(package)];

    int failed(const char* step, DWORD reason = GetLastError()) {
        char detail[96]{};
        std::snprintf(detail, sizeof(detail), "%s=0x%08lX", step, reason);
        pipeLine(detail, STD_ERROR_HANDLE);
        return PackagePathError;
    }

    int openFolder(PCWSTR packageDir) {
        if (!packageDir || wcslen(packageDir) < 3 || packageDir[1] != L':' || packageDir[2] != L'\\')
            return failed("PackagePath", ERROR_BAD_PATHNAME);
        dir = packageDir;
        if (GetDriveTypeW(dir.substr(0, 3).c_str()) != DRIVE_FIXED) return failed("NotLocal", ERROR_INVALID_DRIVE);
        folder = CreateFileW(dir.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr,
                             OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
        if (folder == INVALID_HANDLE_VALUE) return failed("OpenFolder");
        BY_HANDLE_FILE_INFORMATION attr{};
        if (!GetFileInformationByHandle(folder, &attr)) return failed("ReadAttributes");
        if (!(attr.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) return failed("NotDirectory", ERROR_DIRECTORY);
        if (attr.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) return failed("ReparsePoint", ERROR_REPARSE_POINT_ENCOUNTERED);

        // TMP can legitimately contain an 8.3 component (e.g. ADMINI~1).
        // Expand the spelling independently, without resolving junctions. Only
        // accept it if it still identifies the exact pinned local directory.
        wchar_t expanded[MAX_PATH]{};
        const DWORD m = GetLongPathNameW(dir.c_str(), expanded, MAX_PATH);
        if (!m) return failed("ExpandDirectory");
        if (m >= MAX_PATH || m + 1 + wcslen(package[2].name) >= MAX_PATH)
            return failed("PathTooLong", ERROR_FILENAME_EXCED_RANGE);
        wchar_t canonical[MAX_PATH + 4]{};
        const DWORD n = GetFinalPathNameByHandleW(folder, canonical, MAX_PATH + 4, FILE_NAME_NORMALIZED);
        if (!n) return failed("ResolveDirectory");
        if (n >= MAX_PATH + 4) return failed("PathTooLong", ERROR_FILENAME_EXCED_RANGE);
        const std::wstring expected = std::wstring(L"\\\\?\\") + expanded;
        if (CompareStringOrdinal(canonical, -1, expected.c_str(), -1, TRUE) != CSTR_EQUAL)
            return failed("RedirectedDirectory", ERROR_REPARSE_POINT_ENCOUNTERED);
        dir = expanded;
        return Ok;
    }

    int verify(PCWSTR packageDir) {
        const int code = openFolder(packageDir);
        if (code != Ok) return code;
        const auto arch=dir+L"\\x64";
        archFolder=CreateFileW(arch.c_str(),FILE_READ_ATTRIBUTES,FILE_SHARE_READ|FILE_SHARE_WRITE,nullptr,
            OPEN_EXISTING,FILE_FLAG_BACKUP_SEMANTICS|FILE_FLAG_OPEN_REPARSE_POINT,nullptr);
        BY_HANDLE_FILE_INFORMATION attr{};
        if(archFolder==INVALID_HANDLE_VALUE || !GetFileInformationByHandle(archFolder,&attr) ||
           (attr.dwFileAttributes&(FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT))!=FILE_ATTRIBUTE_DIRECTORY) return BadPayload;
        for (size_t i = 0; i < _countof(package); ++i) {
            const auto& payload = package[i];
            auto& item = items[i];
            item.path = dir + L"\\" + payload.name;
            if (GetFileAttributesW(item.path.c_str()) & FILE_ATTRIBUTE_REPARSE_POINT) return BadPayload;
            item.pin = CreateFileW(item.path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
            if (item.pin == INVALID_HANDLE_VALUE || !matchesFile(item.pin, payload)) return BadPayload;
            if ((i==1 || i==2) && !trustedSignature(item.path)) return UntrustedPackage;
        }
        return Ok;
    }

    ~PackageFiles() {
        for (auto& file : items) {
            if (file.pin != INVALID_HANDLE_VALUE) CloseHandle(file.pin);
        }
        if (archFolder!=INVALID_HANDLE_VALUE) CloseHandle(archFolder);
        if (folder != INVALID_HANDLE_VALUE) CloseHandle(folder);
    }
};

int prepareDriver(bool install, PCWSTR packageDir) {
    if (install && !stagedDriver().empty()) return Ok;
    PackageFiles files;
    const int verification = files.verify(packageDir);
    if (verification != Ok) return verification;
    if (!install) {
        pipeLine("Verified Amyuni USBMMIDD 2.0.0.1 x64: INF/CAT/DLL/license SHA-256 and CAT/DLL Authenticode. No installation.");
        return Ok;
    }
    const Session session;
    if (!session.id || !session.active || !session.unlocked) return StageLocked;
    wchar_t system[MAX_PATH]{};
    const UINT length = GetSystemDirectoryW(system, MAX_PATH);
    if (!length || length >= MAX_PATH) return StageFailed;
    const auto tool = std::wstring(system) + L"\\pnputil.exe";
    const auto args = L"/add-driver \"" + files.items[0].path + L"\"";
    SHELLEXECUTEINFOW info{};
    info.cbSize = sizeof(info);
    info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
    info.lpFile = tool.c_str();
    info.lpDirectory = system;
    info.lpParameters = args.c_str();
    info.lpVerb = L"open"; // already in our explicitly elevated installer
    info.nShow = SW_HIDE;
    if (!ShellExecuteExW(&info)) return GetLastError() == ERROR_CANCELLED ? NoConsent : Permission;
    Handle installer(info.hProcess);
    if (!installer.value || WaitForSingleObject(installer.value, 120000) != WAIT_OBJECT_0) return StageUnknown;
    DWORD exitCode = 0;
    if (!GetExitCodeProcess(installer.value, &exitCode)) return StageUnknown;
    if (exitCode == ERROR_SUCCESS_REBOOT_REQUIRED) return RestartPending;
    if (exitCode != ERROR_SUCCESS) {
        char detail[40]{};
        std::snprintf(detail, sizeof(detail), "PnPUtil=0x%08lX", exitCode);
        pipeLine(detail, STD_ERROR_HANDLE);
        return StageFailed;
    }
    return stagedDriver().empty() ? StageUnknown : Ok;
}

bool matchesDriver(DEVINST instance, const std::wstring& inf) {
    wchar_t name[MAX_PATH]{};
    ULONG count = sizeof(name);
    DEVPROPTYPE type;
    return !inf.empty() && CM_Get_DevNode_PropertyW(instance, &DEVPKEY_Device_DriverInfPath, &type,
        reinterpret_cast<PBYTE>(name), &count, 0) == CR_SUCCESS && type == DEVPROP_TYPE_STRING && count<=sizeof(name) && !name[MAX_PATH-1] &&
        !_wcsicmp(name, inf.c_str());
}

int problemExit(DEVINST instance, ULONG problem) {
    ULONG value=0, size=sizeof(value);
    DEVPROPTYPE type{};
    if (CM_Get_DevNode_PropertyW(instance,&DEVPKEY_Device_ProblemStatus,&type,
            reinterpret_cast<PBYTE>(&value),&size,0)!=CR_SUCCESS ||
        type!=DEVPROP_TYPE_NTSTATUS || size!=sizeof(value)) value=0;
    return deviceProblemExit(problem,value);
}

#include "persistent_display.h"
#include "amyuni_monitor.h"

std::wstring installedPackage() {
    const auto primary=stagedDriver();
    wchar_t id[MAX_DEVICE_ID_LEN]{};wcscpy_s(id,ownInstance);
    DEVINST dev{};
    if (CM_Locate_DevNodeW(&dev,id,CM_LOCATE_DEVNODE_NORMAL)==CR_SUCCESS && !matchesDriver(dev,primary)) {
        persistent_display::Node node;
        bool old=false;
        if (!node.open() && node.exists && node.owned(&old) && old) {
            for(const auto& fingerprint:legacyInf) {
                const auto inf=stagedDriver(&fingerprint);
                if(matchesDriver(dev,inf))return inf;
            }
            return {};
        }
    }
    return primary;
}

bool setupSession() {
    const Session s;
    return s.id && s.known && s.active && s.unlocked && defaultInput();
}

// USBMMIDD v2 control protocol also used by RustDesk 1.5.5. Bind the
// interface to the exact marked devnode rather than opening the first one.
std::wstring amyuniPath(DEVINST expected) {
    GUID cls={0xb5ffd75f,0xda40,0x4353,{0x8f,0xf8,0xb6,0xda,0xf6,0xf1,0xd8,0xca}};
    ULONG chars=0;
    if(CM_Get_Device_Interface_List_SizeW(&chars,&cls,nullptr,CM_GET_DEVICE_INTERFACE_LIST_PRESENT)!=CR_SUCCESS ||
        chars<3 || chars>32768)return {};
    std::vector<wchar_t> buf(chars+2);
    if(CM_Get_Device_Interface_ListW(&cls,nullptr,buf.data(),chars,CM_GET_DEVICE_INTERFACE_LIST_PRESENT)!=CR_SUCCESS)return {};
    std::wstring path(buf.data());
    if(path.empty() || path.size()+2>chars || buf[path.size()+1])return {};
    wchar_t id[MAX_DEVICE_ID_LEN]{};ULONG bytes=sizeof(id)-sizeof(wchar_t);DEVPROPTYPE type{};DEVINST current{};
    if(CM_Get_Device_Interface_PropertyW(path.c_str(),&DEVPKEY_Device_InstanceId,&type,reinterpret_cast<PBYTE>(id),&bytes,0)!=CR_SUCCESS ||
        type!=DEVPROP_TYPE_STRING || _wcsicmp(id,ownInstance) || CM_Locate_DevNodeW(&current,id,CM_LOCATE_DEVNODE_NORMAL)!=CR_SUCCESS || current!=expected)return {};
    return path;
}

bool noOtherMonitors(PCWSTR owned);
bool hasOtherPresentMonitor(PCWSTR owned);
bool canRestoreHere() {
    const Session s;
    return localConsole(s) && outputCount(s)==0 && noOtherMonitors(nullptr);
}

int ensureAmyuni(const std::wstring& inf,bool restore) {
    if (inf.empty() || inf!=stagedDriver())return IdentityMismatch;
    if (persistent_display::otherAdapter(inf))return AdapterBusy;
    return amyuni::ensureMonitor([&]{return persistentStatus(inf);},[&](DEVINST adapter)->int {
        const auto path=amyuniPath(adapter);
        if(path.empty())return InterfaceUnavailable;
        wchar_t system[MAX_PATH]{};
        const auto len=GetSystemDirectoryW(system,MAX_PATH);
        if(!len || len>=MAX_PATH)return PackagePathError;
        const auto binary=std::wstring(system)+L"\\drivers\\UMDF\\usbmmIdd.dll";
        Handle dll(CreateFileW(binary.c_str(),GENERIC_READ,FILE_SHARE_READ,nullptr,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT,nullptr));
        if(dll.value==INVALID_HANDLE_VALUE || !matchesFile(dll.value,package[2]))return BadPayload;
        Handle dev(CreateFileW(path.c_str(),GENERIC_READ|GENERIC_WRITE,FILE_SHARE_READ|FILE_SHARE_WRITE,
                              nullptr,OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,nullptr));
        if(dev.value==INVALID_HANDLE_VALUE) return GetLastError()==ERROR_ACCESS_DENIED?Permission:InterfaceUnavailable;
        if(persistent_display::otherAdapter(inf) || amyuniPath(adapter)!=path)return AdapterBusy;
        if(!setupSession() || (restore && !canRestoreHere()))return StageLocked;
        const auto now=persistentStatus(inf);
        if(now.adapter!=adapter || !now.owned || now.legacy)return IdentityMismatch;
        if(now.error)return now.error;
        if(now.monitor)return Ok; // arrived while opening the handle; never add a second
        if(!amyuni::eligible(now))return OperationPending;
        DWORD returned=0;BYTE command[4]={0x10,0,0,0};
        return DeviceIoControl(dev.value,2307084,command,sizeof(command),nullptr,0,&returned,nullptr)?Ok:AddMonitorFailed;
    },[]{Sleep(250);});
}

int closeAmyuni(const std::wstring& inf) {
    if (inf.empty() || inf!=stagedDriver())return IdentityMismatch;
    if (persistent_display::otherAdapter(inf))return AdapterBusy;
    return amyuni::removeMonitor([&]{return persistentStatus(inf);},[&](DEVINST adapter)->int {
        const auto path=amyuniPath(adapter);
        if(path.empty())return InterfaceUnavailable;
        wchar_t system[MAX_PATH]{};
        const auto len=GetSystemDirectoryW(system,MAX_PATH);
        if(!len || len>=MAX_PATH)return PackagePathError;
        const auto binary=std::wstring(system)+L"\\drivers\\UMDF\\usbmmIdd.dll";
        Handle dll(CreateFileW(binary.c_str(),GENERIC_READ,FILE_SHARE_READ,nullptr,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT,nullptr));
        if(dll.value==INVALID_HANDLE_VALUE || !matchesFile(dll.value,package[2]))return BadPayload;
        Handle dev(CreateFileW(path.c_str(),GENERIC_READ|GENERIC_WRITE,FILE_SHARE_READ|FILE_SHARE_WRITE,
                              nullptr,OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,nullptr));
        if(dev.value==INVALID_HANDLE_VALUE) return GetLastError()==ERROR_ACCESS_DENIED?Permission:InterfaceUnavailable;
        if(persistent_display::otherAdapter(inf) || amyuniPath(adapter)!=path)return AdapterBusy;
        const auto now=persistentStatus(inf);
        if(now.adapter!=adapter || !now.owned || now.legacy)return IdentityMismatch;
        if(now.error && now.error!=MonitorFault)return now.error;
        if(!now.monitor)return Ok;
        DWORD returned=0;BYTE command[4]={0x00,0,0,0};
        return DeviceIoControl(dev.value,2307084,command,sizeof(command),nullptr,0,&returned,nullptr)?Ok:AddMonitorFailed;
    },[]{Sleep(250);});
}

int resumeMonitor() {
    if (!displaySupported())return UnsupportedDisplay;
    if (!canRestoreHere())return StageLocked;
    Handle guard(CreateMutexW(nullptr,FALSE,persistent_display::lockName));
    if (!guard.value || GetLastError()==ERROR_ALREADY_EXISTS)return AdapterBusy;
    const auto inf=stagedDriver();
    const auto state=persistentStatus(inf);
    if (!amyuni::eligible(state))return state.error?state.error:IdentityMismatch;
    return ensureAmyuni(inf,true);
}

int closeMonitor() {
    if (!displaySupported())return UnsupportedDisplay;
    Handle guard(CreateMutexW(nullptr,FALSE,persistent_display::lockName));
    if (!guard.value || GetLastError()==ERROR_ALREADY_EXISTS)return AdapterBusy;
    const auto inf=stagedDriver();
    const auto state=persistentStatus(inf);
    if (!state.present || !state.owned || state.legacy || !state.bound || !state.started)
        return state.error ? state.error : IdentityMismatch;
    if (!state.monitor && !state.error) return Ok;
    return closeAmyuni(inf);
}

// Elevate only the installer, never the network server. There is no client-
// supplied driver path, device id, command line or process to execute.
int launchInstaller(bool remove) {
    if (!setupSession()) return StageLocked;
    if (!remove && !displaySupported())return UnsupportedDisplay;
    const auto inf=installedPackage();
    const auto state=persistentStatus(inf);
    if (!remove && state.legacy)return LegacyDisplay;
    if (!remove && state.owned && state.bound && state.started && !state.error) return Ok;
    if (remove && !state.owned) return state.error ? state.error : state.present ? IdentityMismatch : Ok;
    if (!remove && ((!state.owned && (state.present || state.error)) || persistent_display::otherAdapter(inf))) return AdapterBusy;
    wchar_t exe[32768]{},system[MAX_PATH]{};
    const auto len=GetModuleFileNameW(nullptr,exe,32768);
    const auto size=GetSystemDirectoryW(system,MAX_PATH);
    if (!len || len>=32768 || !size || size>=MAX_PATH) return BadRequest;
    SHELLEXECUTEINFOW action{};
    action.cbSize=sizeof(action);
    action.fMask=SEE_MASK_NOCLOSEPROCESS|SEE_MASK_NOASYNC|SEE_MASK_FLAG_NO_UI;
    action.lpFile=exe;
    action.lpDirectory=system;
    action.lpVerb=L"runas";
    action.lpParameters=remove?L"--display-helper --remove-elevated":L"--display-helper --install-elevated";
    action.nShow=SW_HIDE;
    if (!ShellExecuteExW(&action)) return GetLastError()==ERROR_CANCELLED?NoConsent:Permission;
    Handle child(action.hProcess);
    if (!child.value || WaitForSingleObject(child.value,180000)!=WAIT_OBJECT_0) return StageUnknown;
    DWORD code=0;
    return GetExitCodeProcess(child.value,&code)?static_cast<int>(code):StageUnknown;
}

int changeDisplay(bool remove,PCWSTR packageDir) {
    if (!IsUserAnAdmin()) return Permission;
    if (!setupSession()) return StageLocked;
    if (remove) {
        const auto installed=installedPackage();
        const auto state=persistentStatus(installed);
        if (!state.owned)return state.error?state.error:state.present?IdentityMismatch:Ok;
        return removePersistent(installed,state.legacy);
    }
    if (!displaySupported())return UnsupportedDisplay;
    Handle guard(CreateMutexW(nullptr,FALSE,persistent_display::lockName));
    if (!guard.value || GetLastError()==ERROR_ALREADY_EXISTS)return AdapterBusy;
    auto inf=stagedDriver();
    const auto before=persistentStatus(inf);
    if (before.legacy)return LegacyDisplay;
    if ((!before.owned && (before.present || before.error)) || persistent_display::otherAdapter(inf))return AdapterBusy;
    if (before.bound && before.error)return before.error;
    if (before.owned && !before.bound && before.error!=MissingDriver && ((before.error>>16)&0xff)!=CM_PROB_FAILED_INSTALL)
        return before.error?before.error:IdentityMismatch;
    if (inf.empty()) {
        if (!packageDir) return MissingDriver;
        const int rc=prepareDriver(true,packageDir);
        if (rc!=Ok) return rc;
        inf=stagedDriver();
    }
    if (inf.empty()) return MissingDriver;
    if (!setupSession()) return StageLocked;
    const int installed=installPersistent(inf);
    if (installed!=Ok)return installed;
    return amyuni::waitStarted([&]{return persistentStatus(inf);},[]{Sleep(250);});
}

std::wstring adapterInstance(const DISPLAYCONFIG_PATH_INFO& path) {
    DISPLAYCONFIG_ADAPTER_NAME adapter{};
    adapter.header = {DISPLAYCONFIG_DEVICE_INFO_GET_ADAPTER_NAME, sizeof(adapter), path.targetInfo.adapterId, 0};
    if (DisplayConfigGetDeviceInfo(&adapter.header) != ERROR_SUCCESS) return {};
    wchar_t id[MAX_DEVICE_ID_LEN]{};
    DEVPROPTYPE type;
    ULONG count = sizeof(id);
    if (CM_Get_Device_Interface_PropertyW(adapter.adapterDevicePath, &DEVPKEY_Device_InstanceId, &type,
        reinterpret_cast<PBYTE>(id), &count, 0) != CR_SUCCESS || type != DEVPROP_TYPE_STRING) return {};
    return id;
}

bool isVirtualPath(const DISPLAYCONFIG_PATH_INFO& path, std::wstring id, bool remote) {
    if (remoteAdapterId(id)) return false;
    if (virtualAdapterId(id)) return true;
    if (path.targetInfo.outputTechnology == DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INDIRECT_VIRTUAL &&
        (!remote || !id.empty())) return true;
    // Some indirect drivers report HDMI. Check the active adapter, not just a staged INF.
    if (id.empty()) return false;
    DEVINST dev{};
    if (CM_Locate_DevNodeW(&dev,id.data(),CM_LOCATE_DEVNODE_NORMAL)!=CR_SUCCESS) return false;
    wchar_t ids[2048]{};
    ULONG count = sizeof(ids)-4;
    DEVPROPTYPE type;
    if (CM_Get_DevNode_PropertyW(dev,&DEVPKEY_Device_HardwareIds,&type,
        reinterpret_cast<PBYTE>(ids),&count,0)!=CR_SUCCESS || type!=DEVPROP_TYPE_STRING_LIST) return false;
    for (auto p=ids; *p; p+=wcslen(p)+1) {
        if (!_wcsicmp(p,hwid) || !_wcsicmp(p,L"Root\\MttVDD") || !_wcsicmp(p,L"MttVDD")) return true;
    }
    return false;
}

bool activeRdp(const Session& s) {
    if (!s.known || !s.id || !s.active || !s.unlocked || !s.remote || !defaultInput()) return false;
    LPWSTR data=nullptr;
    DWORD size=0;
    if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE,s.id,WTSClientProtocolType,&data,&size)) return false;
    const bool rdp=data && size>=sizeof(USHORT) && *reinterpret_cast<USHORT*>(data)==2;
    WTSFreeMemory(data);
    return rdp;
}

// Diagnostics only. Never infer monitor ownership from the connection type.
bool exclusiveRdp(const Session& s) {
    if (!activeRdp(s) || s.console==0xffffffff || s.console==s.id) return false;
    PWTS_SESSION_INFOW sessions=nullptr;
    DWORD count=0;
    if (!WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE,0,1,&sessions,&count)) return false;
    bool alone=true, found=false;
    for (DWORD i=0;i<count && alone;++i) {
        const auto& row=sessions[i];
        if (row.SessionId==s.id) {found=row.State==WTSActive;continue;}
        if (!row.SessionId || row.State==WTSListen || row.State==WTSDown || row.State==WTSReset) continue;
        if (row.State==WTSActive || row.State==WTSShadow) { alone=false; break; }
        LPWSTR user=nullptr;
        DWORD bytes=0;
        if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE,row.SessionId,WTSUserName,&user,&bytes)) {
            alone=false; break;
        }
        alone=user && bytes>=sizeof(wchar_t) && !user[0];
        WTSFreeMemory(user);
    }
    WTSFreeMemory(sessions);
    return found && alone;
}

MonitorOwner monitorOwner(DEVINST node, PCWSTR owned) {
    for (int depth=0;depth<12;++depth) {
        wchar_t id[MAX_DEVICE_ID_LEN]{};
        if (CM_Get_Device_IDW(node,id,MAX_DEVICE_ID_LEN,0)!=CR_SUCCESS) return MonitorOwner::Unknown;
        if (owned && !_wcsicmp(id,owned)) return MonitorOwner::Temporary;
        if (remoteAdapterId(id)) return MonitorOwner::Rdp;
        // The stable hardware ID may identify RDP even when the instance id
        // only says ROOT\DISPLAY. Do not rely on localized friendly names.
        wchar_t hardware[1024]{};
        ULONG bytes=sizeof(hardware)-4;
        DEVPROPTYPE type{};
        if (CM_Get_DevNode_PropertyW(node,&DEVPKEY_Device_HardwareIds,&type,
                reinterpret_cast<PBYTE>(hardware),&bytes,0)==CR_SUCCESS && type==DEVPROP_TYPE_STRING_LIST) {
            for (auto p=hardware;*p;p+=wcslen(p)+1) if (remoteAdapterId(p)) return MonitorOwner::Rdp;
        }
        if (virtualAdapterId(id) || !_wcsnicmp(id,L"PCI\\",4) || !_wcsnicmp(id,L"USB\\",4)) return MonitorOwner::Other;
        DEVINST parent{};
        if (CM_Get_Parent(&parent,node,0)!=CR_SUCCESS) return MonitorOwner::Unknown;
        node=parent;
    }
    return MonitorOwner::Unknown;
}

// A physical monitor may be present on the console even if RDP hides it from
// EnumDisplayMonitors. Inspect connected monitor devnodes, not just adapters.
bool noOtherMonitors(PCWSTR owned) {
    HDEVINFO set=SetupDiGetClassDevsW(&GUID_DEVCLASS_MONITOR,nullptr,nullptr,DIGCF_PRESENT);
    if (set==INVALID_HANDLE_VALUE) return false;
    SP_DEVINFO_DATA item{};item.cbSize=sizeof(item);
    bool clear=false;
    for (DWORD i=0;;++i) {
        if (!SetupDiEnumDeviceInfo(set,i,&item)) {clear=GetLastError()==ERROR_NO_MORE_ITEMS;break;}
        const auto kind=monitorOwner(item.DevInst,owned);
        if (kind!=MonitorOwner::Rdp && kind!=MonitorOwner::Temporary) break;
    }
    SetupDiDestroyDeviceInfoList(set);
    return clear;
}

bool hasOtherPresentMonitor(PCWSTR owned) {
    HDEVINFO set=SetupDiGetClassDevsW(&GUID_DEVCLASS_MONITOR,nullptr,nullptr,DIGCF_PRESENT);
    if (set==INVALID_HANDLE_VALUE) return false;
    SP_DEVINFO_DATA item{};item.cbSize=sizeof(item);
    bool other=false;
    for (DWORD i=0;;++i) {
        if (!SetupDiEnumDeviceInfo(set,i,&item)) break;
        const auto kind=monitorOwner(item.DevInst,owned);
        if (kind==MonitorOwner::Other) { other=true; break; }
    }
    SetupDiDestroyDeviceInfoList(set);
    return other;
}

// Bind a visible GDI source to its devnode even when CCD is inaccessible in RDP.
MonitorOwner visibleOwner(PCWSTR name, PCWSTR owned) {
    for (DWORD i=0;i<128;++i) {
        DISPLAY_DEVICEW adapter{};adapter.cb=sizeof(adapter);
        if (!EnumDisplayDevicesW(nullptr,i,&adapter,0)) break;
        if (_wcsicmp(adapter.DeviceName,name)) continue;
        if (!(adapter.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) ||
            (adapter.StateFlags & DISPLAY_DEVICE_MIRRORING_DRIVER)) return MonitorOwner::Unknown;
        if ((adapter.StateFlags & DISPLAY_DEVICE_REMOTE) || remoteAdapterId(adapter.DeviceID)) return MonitorOwner::Rdp;
        if (owned && !_wcsicmp(adapter.DeviceID,owned)) return MonitorOwner::Temporary;
        DISPLAY_DEVICEW monitor{};monitor.cb=sizeof(monitor);
        if (EnumDisplayDevicesW(name,0,&monitor,EDD_GET_DEVICE_INTERFACE_NAME)) {
            wchar_t id[MAX_DEVICE_ID_LEN]{};
            DEVPROPTYPE type{};ULONG bytes=sizeof(id);
            DEVINST dev{};
            if (CM_Get_Device_Interface_PropertyW(monitor.DeviceID,&DEVPKEY_Device_InstanceId,&type,
                reinterpret_cast<PBYTE>(id),&bytes,0)==CR_SUCCESS && type==DEVPROP_TYPE_STRING &&
                CM_Locate_DevNodeW(&dev,id,CM_LOCATE_DEVNODE_NORMAL)==CR_SUCCESS) return monitorOwner(dev,owned);
        }
        break;
    }
    return MonitorOwner::Unknown;
}

struct RemoteProbe {
    PCWSTR owned;
    RemoteOutputs outputs{};
    RECT bounds{};
};

BOOL CALLBACK remoteMonitor(HMONITOR monitor,HDC,LPRECT,LPARAM raw) {
    auto& probe=*reinterpret_cast<RemoteProbe*>(raw);
    MONITORINFOEXW info{};info.cbSize=sizeof(info);
    if (!GetMonitorInfoW(monitor,&info) || IsRectEmpty(&info.rcMonitor)) return FALSE;
    try {
        auto owner=visibleOwner(info.szDevice,probe.owned);
        probe.outputs.add(owner);
        if (owner==MonitorOwner::Temporary) {
            probe.bounds=info.rcMonitor;
        }
        return TRUE;
    } catch (...) {return FALSE;}
}

const char* remoteDemand(const Session& s) {
    if (!activeRdp(s)) return "unavailable";
    RemoteProbe probe{nullptr};
    if (!EnumDisplayMonitors(nullptr,nullptr,remoteMonitor,reinterpret_cast<LPARAM>(&probe)) ||
        !probe.outputs.onlyRemote()) return "other-output";
    if (!exclusiveRdp(s)) return "shared-or-unknown";
    if (!noOtherMonitors(nullptr)) return "physical-or-unknown";
    return "rdp-only";
}

// A single source can be cloned to another monitor. Reject it rather than
// changing the resolution of a physical screen or another application's display.
std::wstring uniqueSource(const wchar_t* instanceId, bool* other = nullptr) {
    std::vector<DISPLAYCONFIG_PATH_INFO> route;
    if (!activePaths(route)) return {};
    std::set<std::wstring> seen, clones;
    std::wstring owned;
    for (const auto& path : route) {
        if (!(path.flags & DISPLAYCONFIG_PATH_ACTIVE) || !path.targetInfo.targetAvailable) continue;
        DISPLAYCONFIG_SOURCE_DEVICE_NAME source{};
        source.header = {DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, sizeof(source), path.sourceInfo.adapterId, path.sourceInfo.id};
        if (DisplayConfigGetDeviceInfo(&source.header) != ERROR_SUCCESS) return {};
        if (!seen.insert(source.viewGdiDeviceName).second) clones.insert(source.viewGdiDeviceName);
        if (_wcsicmp(adapterInstance(path).c_str(), instanceId)) continue;
        if (!owned.empty()) return {};
        owned = source.viewGdiDeviceName;
    }
    if (other) *other = !owned.empty() && seen.size() > 1;
    return clones.count(owned) ? std::wstring{} : owned;
}

} // namespace

// Bind a request to the monitors that actually intersect it. The identity is
// internal to the workers: it is never sent to the MCP client.
static CaptureOutput inspectOutputs(const RECT& area, bool defaultTarget) {
    struct Selection {
        RECT area;
        std::vector<VisibleOutput> screens;
        std::set<std::string> keys;
    } selected{area,{},{}};
    auto visit = [](HMONITOR m,HDC,LPRECT r,LPARAM raw)->BOOL {
        auto& ctx = *reinterpret_cast<Selection*>(raw);
        RECT hit{};
        if (!IntersectRect(&hit,r,&ctx.area)) return TRUE;
        MONITORINFOEXW info{};
        info.cbSize=sizeof(info);
        if (!GetMonitorInfoW(m,&info)) return FALSE;
        try {
            ctx.screens.push_back({info.szDevice, info.rcMonitor, (info.dwFlags & MONITORINFOF_PRIMARY)!=0});
            ctx.keys.insert(std::to_string(reinterpret_cast<uintptr_t>(m))+":"+
                std::to_string(r->left)+":"+std::to_string(r->top)+":"+
                std::to_string(r->right)+":"+std::to_string(r->bottom));
        } catch (...) {return FALSE;}
        return TRUE;
    };
    if (!EnumDisplayMonitors(nullptr,nullptr,visit,reinterpret_cast<LPARAM>(&selected)) || selected.keys.empty()) return {};
    const bool remote=remoteDesktopSession();
    // QueryDisplayConfig can be denied under RDP. EnumDisplayDevices is a
    // fallback only for adapters matching an actual, attached HMONITOR.
    if (remote) {
        for (DWORD i=0; i<128; ++i) {
            DISPLAY_DEVICEW adapter{}; adapter.cb=sizeof(adapter);
            if (!EnumDisplayDevicesW(nullptr,i,&adapter,0)) break;
            if (!(adapter.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) ||
                (adapter.StateFlags & DISPLAY_DEVICE_MIRRORING_DRIVER)) continue;
            for (auto& screen:selected.screens) {
                if (_wcsicmp(screen.name.c_str(),adapter.DeviceName)) continue;
                screen.remoteAdapter=(adapter.StateFlags & DISPLAY_DEVICE_REMOTE)!=0 || remoteAdapterId(adapter.DeviceID);
                screen.independent=virtualAdapterId(adapter.DeviceID) || (!screen.remoteAdapter &&
                    visibleOwner(screen.name.c_str(),ownInstance)==MonitorOwner::Temporary);
            }
        }
    }
    std::vector<DISPLAYCONFIG_PATH_INFO> paths;
    if (!activePaths(paths)) paths.clear();
    std::set<std::string> targets;
    for (const auto& path:paths) {
        if (!(path.flags & DISPLAYCONFIG_PATH_ACTIVE) || !path.targetInfo.targetAvailable) continue;
        DISPLAYCONFIG_SOURCE_DEVICE_NAME source{};
        source.header={DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME,sizeof(source),path.sourceInfo.adapterId,path.sourceInfo.id};
        if (DisplayConfigGetDeviceInfo(&source.header)!=ERROR_SUCCESS) continue;
        auto hit=std::find_if(selected.screens.begin(),selected.screens.end(),[&](const VisibleOutput& screen){
            return !_wcsicmp(screen.name.c_str(),source.viewGdiDeviceName);
        });
        if (hit==selected.screens.end()) continue;
        const auto id=adapterInstance(path);
        hit->remoteAdapter |= remoteAdapterId(id);
        hit->independent |= isVirtualPath(path,id,remote);
        const auto& adapter=path.targetInfo.adapterId;
        targets.insert(std::to_string(adapter.HighPart)+":"+std::to_string(adapter.LowPart)+":"+
            std::to_string(path.sourceInfo.id)+":"+std::to_string(path.targetInfo.id));
    }
    auto out=chooseOutput(selected.screens,remote,!targets.empty(),defaultTarget);
    for (const auto& k:selected.keys) out.identity+=k+";";
    for (const auto& target:targets) out.identity+=target+";";
    // Include the mapping in the input guard, even if dimensions did not change.
    for (const auto& screen:selected.screens) {
        if (screen.independent && !screen.remoteAdapter) {
            out.identity+="v:"+std::to_string(screen.bounds.left)+":"+std::to_string(screen.bounds.top)+
                (screen.primary?":p;":":s;");
        }
    }
    return out;
}

CaptureOutput captureOutput(const RECT& area) { return inspectOutputs(area,false); }

CaptureOutput defaultDesktopOutput() {
    const LONG x=GetSystemMetrics(SM_XVIRTUALSCREEN), y=GetSystemMetrics(SM_YVIRTUALSCREEN);
    return inspectOutputs({x,y,x+GetSystemMetrics(SM_CXVIRTUALSCREEN),y+GetSystemMetrics(SM_CYVIRTUALSCREEN)},true);
}

// No caller-supplied handle or display index. Fail closed on clones, foreign
// virtual devices, inactive paths, driver mismatch or a remote user connection.
extern "C" int pcmcp_owned_console_bounds(RECT* bounds) try {
    if (!bounds) return 0;
    const Session s;
    if (!localConsole(s) || outputCount(s)!=1 || GetSystemMetrics(SM_CMONITORS)!=1) return 0;
    const auto inf=installedPackage();
    const auto device=persistentStatus(inf);
    if (!displaySupported() || device.legacy || !device.present || !device.owned || !device.bound || !device.started || !device.monitor || !device.healthy || device.error) return 0;
    bool other=false;
    const auto source=uniqueSource(ownInstance,&other);
    if (other || source.empty()) return 0;
    MONITORINFOEXW info{};info.cbSize=sizeof(info);
    const auto m=MonitorFromPoint({0,0},MONITOR_DEFAULTTONULL);
    if (!m || !GetMonitorInfoW(m,&info) || _wcsicmp(info.szDevice,source.c_str()) ||
        IsRectEmpty(&info.rcMonitor) || captureOutput(info.rcMonitor).route!="virtual") return 0;
    if (!localConsole(Session{})) return 0;
    *bounds=info.rcMonitor;
    return 1;
} catch (...) {return 0;}

// Fast read-only probe for the tray. No driver enumeration or child process.
extern "C" int pcmcp_driver_staged() try {return stagedDriver().empty()?0:1;} catch (...) {return 0;}

extern "C" int pcmcp_local_output_count() try {
    return outputCount(Session{});
} catch (...) { return -1; }

// Directory-only validation, also used before extracting the embedded files.
extern "C" int pcmcp_check_display_folder(PCWSTR path) try {
    PackageFiles files;
    return files.openFolder(path);
} catch (...) { return PackagePathError; }

extern "C" int pcmcp_display(int argc, const wchar_t* const* argv, PCWSTR packageDir) try {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    if (argc == 2 && !wcscmp(argv[1], L"--verify-driver")) return prepareDriver(false, packageDir);
    if (argc == 2 && !wcscmp(argv[1], L"--resume-monitor")) return resumeMonitor();
    if (argc == 2 && !wcscmp(argv[1], L"--close-monitor")) return closeMonitor();
    if (argc == 2 && !wcscmp(argv[1], L"--install-driver")) return launchInstaller(false);
    if (argc == 2 && !wcscmp(argv[1], L"--remove-device")) return launchInstaller(true);
    if (argc == 2 && !wcscmp(argv[1], L"--install-elevated")) return changeDisplay(false,packageDir);
    if (argc == 2 && !wcscmp(argv[1], L"--remove-elevated")) return changeDisplay(true,nullptr);
    if (argc == 2 && !wcscmp(argv[1], L"--capture-status")) {
        const Session s;
        char status[260]{};
        std::snprintf(status,sizeof(status),"{\"session\":%lu,\"console\":%lu,\"known\":%s,\"active\":%s,\"remote\":%s,\"unlocked\":%s,\"localOutputs\":%d}",
            s.id,s.console,s.known?"true":"false",s.active?"true":"false",s.remote?"true":"false",s.unlocked?"true":"false",outputCount(s));
        return pipeLine(status)?Ok:ParentClosed;
    }
    if (argc == 2 && !wcscmp(argv[1], L"--status")) {
        const Session s;
        const auto inf=installedPackage();
        const bool staged = !inf.empty();
        const auto device=persistentStatus(inf);
        const bool busy=persistent_display::otherAdapter(inf);
        const bool supported=displaySupported();
        const bool virtualPreferred=s.active && s.unlocked && s.remote && defaultDesktopOutput().route=="virtual";
        const char* demand=!s.remote?"local":virtualPreferred?"existing":remoteDemand(s);
        RECT bounds{};
        const bool local=localConsole(s), independent=local && pcmcp_owned_console_bounds(&bounds)==1;
        const auto outputId=independent?captureOutput(bounds).identity:std::string{};
        char status[1200]{};
        const int chars=std::snprintf(status, sizeof(status), "{\"session\":%lu,\"console\":%lu,\"active\":%s,\"remote\":%s,\"unlocked\":%s,\"staged\":%s,\"busy\":%s,\"monitors\":%d,\"localOutputs\":%d,\"virtualPreferred\":%s,\"rdpDemand\":\"%s\",\"consoleLogin\":\"%s\",\"localConsole\":%s,\"ownedPath\":%s,\"width\":%ld,\"height\":%ld,\"devicePresent\":%s,\"deviceOwned\":%s,\"driverBound\":%s,\"driverStarted\":%s,\"monitorPresent\":%s,\"deviceError\":%d,\"outputId\":\"%s\"}",
            s.id, s.console, s.active ? "true" : "false", s.remote ? "true" : "false", s.unlocked ? "true" : "false",
            staged ? "true" : "false", busy ? "true" : "false", GetSystemMetrics(SM_CMONITORS), outputCount(s),virtualPreferred?"true":"false",demand,
            consoleLogin(s.console),local?"true":"false",independent?"true":"false",bounds.right-bounds.left,bounds.bottom-bounds.top,
            device.present?"true":"false",device.owned?"true":"false",device.bound?"true":"false",device.started?"true":"false",
            device.monitor?"true":"false",device.error,outputId.c_str());
        if (chars<0 || static_cast<size_t>(chars)>=sizeof(status)) return StageUnknown;
        std::string report(status,static_cast<size_t>(chars)-1);
        report+=supported?",\"displaySupported\":true":",\"displaySupported\":false";
        report+=device.legacy?",\"legacyDevice\":true":",\"legacyDevice\":false";
        report+=device.healthy?",\"monitorHealthy\":true":",\"monitorHealthy\":false";
        report+=(supported && !busy && amyuni::eligible(device))?",\"canResumeMonitor\":true":",\"canResumeMonitor\":false";
        report+=(supported && !busy && amyuni::removable(device))?",\"canCloseMonitor\":true":",\"canCloseMonitor\":false";
        report+=hasOtherPresentMonitor(ownInstance)?",\"otherMonitorPresent\":true":",\"otherMonitorPresent\":false";
        const bool unknown=(!device.owned && (device.present || device.error)) || device.error==IdentityMismatch;
        report+=unknown?",\"driverProvider\":\"unknown\"}":device.legacy?",\"driverProvider\":\"mtt-legacy\"}":",\"driverProvider\":\"amyuni\"}";
        return pipeLine(report.c_str()) ? Ok : ParentClosed;
    }
    return BadRequest;
} catch (...) { return CreateFailed; }
