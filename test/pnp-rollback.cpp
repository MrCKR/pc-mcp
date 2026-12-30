// Compile this file alone; deliberately do not link SetupAPI, NewDev or
// ConfigMgr. Exercise the actual removal path against a memory-only device.
#define _WIN32_WINNT 0x0A00
#ifdef NDEBUG
#error Build the rollback test with assertions enabled.
#endif
#include <windows.h>
#include <cfgmgr32.h>
#include <setupapi.h>
#include <newdev.h>
#include <initguid.h>
#include <devpkey.h>
#include <devguid.h>
#include <cassert>
#include <cstdio>
#include <cstdlib>
#include "../native/capture_route.h"

namespace {
enum Code {Ok=0,MissingDriver=3,AdapterBusy=4,Permission=5,CreateFailed=6,NoOutput=7,
           IdentityMismatch=10,NotRemoved=11,BadPayload=13,PackagePathError=15,StageUnknown=17,
           RestartPending=18,TopologyUnknown=21,InterfaceUnavailable=27,AddMonitorFailed=28,MonitorTimeout=29,MonitorFault=30};
constexpr wchar_t ownInstance[]=L"ROOT\\PC_MCP_VDD\\0000";
struct Handle {HANDLE value;explicit Handle(HANDLE h):value(h){}};
constexpr int package[]={0};
bool matchesFile(HANDLE,int) {std::abort();}
int problemExit(DEVINST,ULONG){std::abort();}

struct Snapshot {
    bool present=true,wrongClass=false,wrongId=false,wrongHardware=false,wrongMarker=false;
    bool hiddenMarker=false,bound=true,foreignInf=false,needRestart=false,denied=false,locked=false;
    bool legacy=false;
    unsigned removals=0;
} node;
bool matchesDriver(DEVINST dev,const std::wstring& inf) {
    assert(dev==72);
    return node.bound && !node.foreignInf && inf==L"oem26.inf";
}
HANDLE mockMutex() {
    SetLastError(node.locked?ERROR_ALREADY_EXISTS:ERROR_SUCCESS);
    return &node;
}
BOOL mockOpen(HDEVINFO set,PCWSTR id,HWND,DWORD,SP_DEVINFO_DATA* d) {
    assert(set==&node && !wcscmp(id,ownInstance));
    if (!node.present) {SetLastError(ERROR_NO_SUCH_DEVINST);return FALSE;}
    d->ClassGuid=node.wrongClass?GUID_DEVCLASS_MONITOR:GUID_DEVCLASS_DISPLAY;
    d->DevInst=72;return TRUE;
}
BOOL mockId(HDEVINFO,SP_DEVINFO_DATA*,PWSTR buf,DWORD n,PDWORD) {
    return wcscpy_s(buf,n,node.wrongId?L"ROOT\\PC_MCP_VDD\\0001":ownInstance)==0;
}
BOOL mockRead(HDEVINFO,SP_DEVINFO_DATA*,const DEVPROPKEY*,DEVPROPTYPE*,PBYTE,DWORD,PDWORD,DWORD);
BOOL mockRemove(HWND,HDEVINFO set,SP_DEVINFO_DATA* d,DWORD flags,PBOOL reboot) {
    assert(set==&node && d->DevInst==72 && flags==0 && reboot);
    ++node.removals;
    if (node.denied) { SetLastError(ERROR_ACCESS_DENIED);return FALSE; }
    *reboot=node.needRestart;node.present=node.needRestart;return TRUE;
}

// Only the allowlisted mocks below can be reached. An unexpected installation,
// binding, path discovery or status call aborts without touching the host.
#define CreateMutexW(...) mockMutex()
#define SetupDiCreateDeviceInfoList(...) static_cast<HDEVINFO>(&node)
#define SetupDiOpenDeviceInfoW mockOpen
#define SetupDiDestroyDeviceInfoList(...) ((void)0)
#define SetupDiGetDeviceInstanceIdW mockId
#define SetupDiGetDevicePropertyW mockRead
#define DiUninstallDevice mockRemove
#define NO_CALL(...) (std::abort(), FALSE)
#define SetupDiGetClassDevsW(...) (std::abort(),INVALID_HANDLE_VALUE)
#define SetupDiEnumDeviceInfo NO_CALL
#define CM_Get_Parent NO_CALL
#define SetupDiGetDeviceRegistryPropertyW NO_CALL
#define SetupDiCreateDeviceInfoW NO_CALL
#define SetupDiSetDeviceRegistryPropertyW NO_CALL
#define SetupDiSetDevicePropertyW NO_CALL
#define SetupDiCallClassInstaller NO_CALL
#define SetupDiGetDeviceInstallParamsW NO_CALL
#define SetupDiSetDeviceInstallParamsW NO_CALL
#define SetupDiBuildDriverInfoList NO_CALL
#define SetupGetInfDriverStoreLocationW NO_CALL
#define SetupDiEnumDriverInfoW NO_CALL
#define SetupDiGetDriverInfoDetailW NO_CALL
#define DiInstallDevice NO_CALL
#define CM_Locate_DevNodeW NO_CALL
#define CM_Get_DevNode_Status NO_CALL
#define CreateFileW(...) (std::abort(),INVALID_HANDLE_VALUE)
#include "../native/persistent_display.h"
#include "../native/amyuni_monitor.h"

BOOL mockRead(HDEVINFO set,SP_DEVINFO_DATA* d,const DEVPROPKEY* key,DEVPROPTYPE* type,
              PBYTE buf,DWORD capacity,PDWORD used,DWORD) {
    assert(set==&node && d->DevInst==72);
    using namespace persistent_display;
    if (key==&DEVPKEY_Device_HardwareIds) {
        *type=DEVPROP_TYPE_STRING_LIST;*used=node.legacy?sizeof(oldHardware):sizeof(rootHardware);
        assert(capacity>=*used);
        memcpy(buf,node.legacy?oldHardware:rootHardware,*used);if(node.wrongHardware)buf[0]='X';return TRUE;
    }
    if (key==&ownerKey) {
        if (node.hiddenMarker) {SetLastError(ERROR_ACCESS_DENIED);return FALSE;}
        assert(capacity>=sizeof(ownerValue));
        *type=DEVPROP_TYPE_GUID;*used=sizeof(ownerValue);
        memcpy(buf,&ownerValue,*used);if(node.wrongMarker)buf[0]^=1;return TRUE;
    }
    assert(key==&DEVPKEY_Device_DriverInfPath && !buf && !capacity);
    SetLastError(node.bound?ERROR_INSUFFICIENT_BUFFER:ERROR_NOT_FOUND);return FALSE;
}
}

int main() {
    for (auto field:{&Snapshot::wrongId,&Snapshot::wrongClass,&Snapshot::wrongMarker,
                     &Snapshot::wrongHardware,&Snapshot::hiddenMarker,&Snapshot::foreignInf}) {
        node={};node.*field=true;
        assert(removePersistent(L"oem26.inf")==IdentityMismatch && node.removals==0 && node.present);
    }
    node={};node.locked=true;assert(removePersistent(L"oem26.inf")==AdapterBusy && node.removals==0);
    node={};node.denied=true;assert(removePersistent(L"oem26.inf")==Permission && node.removals==1 && node.present);
    node={};node.needRestart=true;assert(removePersistent(L"oem26.inf")==RestartPending && node.removals==1);
    node={};node.bound=false;assert(removePersistent(L"oem26.inf")==Ok && !node.present && node.removals==1);
    node={};assert(removePersistent(L"oem26.inf")==Ok && !node.present && node.removals==1);
    assert(removePersistent(L"oem26.inf")==Ok && node.removals==1);
    node={};node.legacy=true;
    assert(removePersistent(L"oem26.inf")==IdentityMismatch && node.removals==0);
    assert(removePersistent(L"oem26.inf",true)==Ok && node.removals==1);
    node={};assert(removePersistent(L"oem26.inf",true)==IdentityMismatch && node.removals==0);
    assert(removePersistent(L"")==IdentityMismatch && node.removals==0);
    std::puts("OK: 16 isolated PnP rollback cases; no real device or package operations");

    PersistentStatus ready{};ready.owned=ready.bound=ready.started=ready.present=true;ready.adapter=72;
    auto check=[&](auto sample,int answer,int expected,int requests){
        int n=0,adds=0;
        int result=amyuni::ensureMonitor([&]{return sample(n++);},[&](DEVINST id){assert(id==72);++adds;return answer;},[]{});
        assert(result==expected && adds==requests);
    };
    auto withScreen=ready;withScreen.monitor=withScreen.healthy=true;
    check([&](int){return withScreen;},Ok,Ok,0);
    check([&](int t){return t>=2?withScreen:ready;},Ok,Ok,0);
    check([&](int t){return t>=4?withScreen:ready;},Ok,Ok,1);
    check([&](int t){return t==4?withScreen:ready;},Ok,MonitorTimeout,1);
    check([&](int){return ready;},Ok,MonitorTimeout,1);
    check([&](int){return ready;},AddMonitorFailed,AddMonitorFailed,1);
    check([&](int t){auto s=ready;if(t==1)s.adapter=80;return s;},Ok,IdentityMismatch,0);
    for(auto code:std::initializer_list<int>{RestartPending,deviceProblemExit(14,0),deviceProblemExit(31,0xc0000001),TopologyUnknown,AdapterBusy}){
        check([&](int){auto s=ready;s.error=code;return s;},Ok,code,0);
    }
    for(auto flag:{&PersistentStatus::present,&PersistentStatus::owned,&PersistentStatus::bound,&PersistentStatus::legacy}){
        check([&](int){auto s=ready;s.*flag=!bool(s.*flag);return s;},Ok,IdentityMismatch,0);
    }
    check([&](int){auto s=withScreen;s.healthy=false;s.error=MonitorFault;return s;},Ok,MonitorFault,0);

    // waitStarted confirms adapter standby without adding any monitor.
    {
        int n=0;
        assert(amyuni::waitStarted([&]{auto s=ready;if(n++<2){s.started=false;s.error=NoOutput;}return s;},[]{})==Ok);
        assert(amyuni::waitStarted([&]{auto s=ready;s.started=false;s.error=NoOutput;return s;},[]{})==NoOutput);
        assert(amyuni::waitStarted([&]{auto s=ready;s.owned=false;return s;},[]{})==IdentityMismatch);
        assert(amyuni::waitStarted([&]{auto s=ready;s.error=RestartPending;return s;},[]{})==RestartPending);
    }

    // removeMonitor detaches once on our own adapter and is idempotent when already off.
    auto checkRemove=[&](auto sample,int answer,int expected,int requests){
        int n=0,removes=0;
        int result=amyuni::removeMonitor([&]{return sample(n++);},[&](DEVINST id){assert(id==72);++removes;return answer;},[]{});
        assert(result==expected && removes==requests);
    };
    checkRemove([&](int){return ready;},Ok,Ok,0);
    checkRemove([&](int t){return t>=2?ready:withScreen;},Ok,Ok,1);
    checkRemove([&](int){return withScreen;},Ok,MonitorTimeout,1);
    checkRemove([&](int){return withScreen;},AddMonitorFailed,AddMonitorFailed,1);
    checkRemove([&](int t){auto s=withScreen;if(t==1)s.adapter=80;return s;},Ok,IdentityMismatch,1);
    checkRemove([&](int){auto s=withScreen;s.owned=false;return s;},Ok,IdentityMismatch,0);
    checkRemove([&](int){auto s=withScreen;s.legacy=true;return s;},Ok,IdentityMismatch,0);
    std::puts("OK: Amyuni standby, on-demand add, detach, restart, bad children, foreign and legacy adapters");
}
