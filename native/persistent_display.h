#pragma once

// Included inside display.cpp's anonymous namespace. A registered ROOT device
// belongs to PnP, not to a process, a logon session or the current desktop.
struct PersistentStatus {
    bool present=false, owned=false, bound=false, started=false, monitor=false;
    bool healthy=false, legacy=false;
    DEVINST adapter=0;
    int error=Ok;
};

namespace persistent_display {
constexpr wchar_t rootHardware[] = L"usbmmIdd\0"; // one REG_MULTI_SZ entry, as declared by Amyuni
constexpr wchar_t oldHardware[] = L"Root\\MttVDD\0";
constexpr wchar_t lockName[] = L"Global\\PcMcpPersistentDisplay-v1";
constexpr DEVPROPKEY ownerKey = {{0xf075aec8,0xa5af,0x4258,{0xbd,0x54,0x11,0x6a,0xdd,0x4c,0x44,0x83}},2};
constexpr GUID ownerValue = {0x20e6aa58,0x58a5,0x4fd2,{0x9b,0xbd,0xd1,0xdc,0xdc,0x46,0x94,0xb3}};

int failure(DWORD error, int fallback=CreateFailed) {
    if (error==ERROR_ACCESS_DENIED || error==ERROR_PRIVILEGE_NOT_HELD) return Permission;
    if (error==ERROR_SUCCESS_REBOOT_REQUIRED || error==ERROR_SUCCESS_RESTART_REQUIRED) return RestartPending;
    if (error==ERROR_DEVINST_ALREADY_EXISTS) return IdentityMismatch;
    if (fallback==CreateFailed && error && (error&0xffff0000UL)==0) return 0x52000000|static_cast<int>(error);
    if (fallback==CreateFailed && (error&0xffff0000UL)==0xe0000000UL) return 0x53000000|static_cast<int>(error&0xffff);
    return fallback;
}

struct Devices {
    HDEVINFO set;
    explicit Devices(HDEVINFO value) : set(value) {}
    Devices(const Devices&)=delete;
    ~Devices() { if (set!=INVALID_HANDLE_VALUE) SetupDiDestroyDeviceInfoList(set); }
};

// DIGCF_PRESENT excludes disconnected/remembered monitors. A name, EDID or
// session-local HMONITOR is not proof of the parent adapter.
int findMonitor(DEVINST adapter, PersistentStatus& state) {
    Devices list(SetupDiGetClassDevsW(&GUID_DEVCLASS_MONITOR,nullptr,nullptr,DIGCF_PRESENT));
    if (list.set==INVALID_HANDLE_VALUE) return TopologyUnknown;
    SP_DEVINFO_DATA item{}; item.cbSize=sizeof(item);
    for (DWORD i=0;;++i) {
        if (!SetupDiEnumDeviceInfo(list.set,i,&item)) return GetLastError()==ERROR_NO_MORE_ITEMS ? Ok : TopologyUnknown;
        DEVINST node=item.DevInst, parent{};
        for (unsigned depth=0;depth<16;++depth) {
            const auto rc=CM_Get_Parent(&parent,node,0);
            if (rc==CR_NO_SUCH_DEVNODE) break;
            if (rc!=CR_SUCCESS || parent==node) return TopologyUnknown;
            if (parent==adapter) {
                if (state.monitor) return AdapterBusy;
                state.monitor=true;
                ULONG flags=0,problem=0;
                if (CM_Get_DevNode_Status(&flags,&problem,item.DevInst,0)!=CR_SUCCESS) return TopologyUnknown;
                state.healthy=(flags&DN_STARTED) && !(flags&DN_HAS_PROBLEM) && !problem;
                if (problem==CM_PROB_NEED_RESTART) return RestartPending;
                if (!state.healthy) return MonitorFault;
                break;
            }
            node=parent;
            if (depth==15) return TopologyUnknown;
        }
    }
}

// Reject competing Amyuni and legacy VDD devices. Never select or modify
// an adapter discovered by this scan. An incomplete scan cannot authorize a bind.
bool otherAdapter(const std::wstring& inf) {
    Devices list(SetupDiGetClassDevsW(&GUID_DEVCLASS_DISPLAY,nullptr,nullptr,DIGCF_PRESENT));
    if (list.set==INVALID_HANDLE_VALUE) return true;
    SP_DEVINFO_DATA item{}; item.cbSize=sizeof(item);
    for (DWORD i=0;;++i) {
        if (!SetupDiEnumDeviceInfo(list.set,i,&item)) return GetLastError()!=ERROR_NO_MORE_ITEMS;
        wchar_t id[MAX_DEVICE_ID_LEN]{};
        if (!SetupDiGetDeviceInstanceIdW(list.set,&item,id,MAX_DEVICE_ID_LEN,nullptr)) return true;
        if (!_wcsicmp(id,ownInstance)) continue; // checked independently on the exact open device
        if (matchesDriver(item.DevInst,inf)) return true;
        wchar_t ids[2048]{};
        DWORD type=0;
        if (!SetupDiGetDeviceRegistryPropertyW(list.set,&item,SPDRP_HARDWAREID,&type,
                reinterpret_cast<PBYTE>(ids),sizeof(ids)-2*sizeof(wchar_t),nullptr)) {
            if (GetLastError()!=ERROR_INVALID_DATA) return true;
            continue;
        }
        if (type!=REG_MULTI_SZ) return true;
        for (auto p=ids;*p;p+=wcslen(p)+1) if (!_wcsicmp(p,rootHardware) || !_wcsicmp(p,L"Root\\usbmmIdd") ||
            !_wcsicmp(p,oldHardware) || !_wcsicmp(p,L"MttVDD")) return true;
    }
}

struct Node : Devices {
    SP_DEVINFO_DATA data{};
    bool exists=false;
    Node() : Devices(SetupDiCreateDeviceInfoList(nullptr,nullptr)) { data.cbSize=sizeof(data); }

    // Open by ID without a class filter, including non-present devices. An
    // occupied ID in the wrong class must never be mistaken for a free slot.
    int open() {
        if (set==INVALID_HANDLE_VALUE) return failure(GetLastError());
        exists=SetupDiOpenDeviceInfoW(set,ownInstance,nullptr,0,&data)!=FALSE;
        if (exists) return Ok;
        const DWORD error=GetLastError();
        return error==ERROR_NO_SUCH_DEVINST ? Ok : failure(error);
    }

    bool owned(bool* legacy=nullptr) {
        wchar_t id[MAX_DEVICE_ID_LEN]{}, ids[MAX_DEVICE_ID_LEN]{};
        // SP_DEVINFO_DATA carries the setup class even before the selected INF
        // has populated its installation properties on a fresh registration.
        DEVPROPTYPE type{}; DWORD bytes=0; GUID marker{};
        if (!SetupDiGetDeviceInstanceIdW(set,&data,id,MAX_DEVICE_ID_LEN,nullptr) || _wcsicmp(id,ownInstance) ||
            !IsEqualGUID(data.ClassGuid,GUID_DEVCLASS_DISPLAY) ||
            !SetupDiGetDevicePropertyW(set,&data,&DEVPKEY_Device_HardwareIds,&type,reinterpret_cast<PBYTE>(ids),sizeof(ids),&bytes,0) ||
            type!=DEVPROP_TYPE_STRING_LIST) return false;
        const bool old=bytes==sizeof(oldHardware) && !ids[_countof(oldHardware)-1] && !_wcsicmp(ids,oldHardware);
        if (old ? !legacy : (bytes!=sizeof(rootHardware) || ids[_countof(rootHardware)-1] || _wcsicmp(ids,rootHardware))) return false;
        if (!SetupDiGetDevicePropertyW(set,&data,&ownerKey,&type,reinterpret_cast<PBYTE>(&marker),sizeof(marker),&bytes,0) ||
            type!=DEVPROP_TYPE_GUID || bytes!=sizeof(marker) || !IsEqualGUID(marker,ownerValue)) return false;
        if (legacy) *legacy=old;
        return true;
    }

    bool unbound() {
        DEVPROPTYPE type{}; DWORD bytes=0;
        return !SetupDiGetDevicePropertyW(set,&data,&DEVPKEY_Device_DriverInfPath,&type,nullptr,0,&bytes,0) &&
            GetLastError()==ERROR_NOT_FOUND;
    }

    int create() {
        // Zero creation flags: pass a complete instance ID, never generate a
        // numbered suffix. Set the marker only on a newly created element.
        GUID marker=ownerValue;
        data={}; data.cbSize=sizeof(data);
        if (!SetupDiCreateDeviceInfoW(set,ownInstance,&GUID_DEVCLASS_DISPLAY,L"PC-MCP Virtual Display",nullptr,0,&data) ||
            !SetupDiSetDeviceRegistryPropertyW(set,&data,SPDRP_HARDWAREID,reinterpret_cast<const BYTE*>(rootHardware),sizeof(rootHardware)) ||
            !SetupDiSetDevicePropertyW(set,&data,&ownerKey,DEVPROP_TYPE_GUID,reinterpret_cast<PBYTE>(&marker),sizeof(marker),0) ||
            !SetupDiCallClassInstaller(DIF_REGISTERDEVICE,set,&data)) return failure(GetLastError());
        exists=true;
        return owned() ? Ok : IdentityMismatch;
    }

    int remove(const std::wstring& inf,bool expectLegacy=false) {
        // Never remove an unknown binding, even if the marker is intact.
        bool old=false;
        if (!owned(&old) || old!=expectLegacy || ((inf.empty() || !matchesDriver(data.DevInst,inf)) && !unbound())) return IdentityMismatch;
        BOOL needReboot=FALSE;
        if (!DiUninstallDevice(nullptr,set,&data,0,&needReboot)) return failure(GetLastError(),NotRemoved);
        return needReboot ? RestartPending : Ok;
    }

    int bind(const std::wstring& inf, PCWSTR path) {
        SP_DEVINSTALL_PARAMS_W params{}; params.cbSize=sizeof(params);
        if (!SetupDiGetDeviceInstallParamsW(set,&data,&params)) return failure(GetLastError());
        if (params.Flags & (DI_NEEDREBOOT|DI_NEEDRESTART)) return RestartPending;
        params.Flags |= DI_ENUMSINGLEINF | DI_QUIETINSTALL;
        if (wcscpy_s(params.DriverPath,path)) return PackagePathError;
        if (!SetupDiSetDeviceInstallParamsW(set,&data,&params) ||
            !SetupDiBuildDriverInfoList(set,&data,SPDIT_COMPATDRIVER)) return failure(GetLastError());
        // SetupDiDestroyDeviceInfoList also frees the per-device driver list.
        wchar_t store[MAX_PATH]{};
        const bool haveStore=SetupGetInfDriverStoreLocationW(path,nullptr,nullptr,store,MAX_PATH,nullptr)!=FALSE;
        SP_DRVINFO_DATA_W driver{}; driver.cbSize=sizeof(driver);
        for (DWORD i=0;;++i) {
            if (!SetupDiEnumDriverInfoW(set,&data,SPDIT_COMPATDRIVER,i,&driver)) {
                const DWORD error=GetLastError();
                return error==ERROR_NO_MORE_ITEMS ? MissingDriver : failure(error);
            }
            struct { SP_DRVINFO_DETAIL_DATA_W info; wchar_t extra[MAX_DEVICE_ID_LEN]; } detail{};
            detail.info.cbSize=sizeof(detail.info);
            if (!SetupDiGetDriverInfoDetailW(set,&data,&driver,&detail.info,sizeof(detail),nullptr)) return failure(GetLastError());
            const auto file=detail.info.InfFileName;
            if ((_wcsicmp(file,path) && (!haveStore || _wcsicmp(file,store))) || _wcsicmp(detail.info.HardwareID,rootHardware)) continue;
            if (otherAdapter(inf)) return AdapterBusy;
            if (!owned()) return IdentityMismatch;
            if (matchesDriver(data.DevInst,inf)) return Ok;
            if (!unbound()) return IdentityMismatch;
            BOOL needReboot=FALSE;
            if (!DiInstallDevice(nullptr,set,&data,&driver,0,&needReboot)) return failure(GetLastError());
            if (needReboot || (SetupDiGetDeviceInstallParamsW(set,&data,&params) &&
                (params.Flags & (DI_NEEDREBOOT|DI_NEEDRESTART)))) return RestartPending;
            return Ok;
        }
    }
};
} // namespace persistent_display

PersistentStatus persistentStatus(const std::wstring& inf) {
    using namespace persistent_display;
    PersistentStatus state;
    Node node;
    state.error=node.open();
    if (state.error || !node.exists) return state;
    state.owned=node.owned(&state.legacy);
    wchar_t id[MAX_DEVICE_ID_LEN]{}; wcscpy_s(id,ownInstance);
    DEVINST current{};
    state.present=CM_Locate_DevNodeW(&current,id,CM_LOCATE_DEVNODE_NORMAL)==CR_SUCCESS && current==node.data.DevInst;
    if (!state.owned) { state.error=IdentityMismatch; return state; }
    if (!state.present) { state.error=NotRemoved; return state; }
    state.adapter=current;
    state.bound=!inf.empty() && matchesDriver(current,inf);
    ULONG flags=0, problem=0;
    if (CM_Get_DevNode_Status(&flags,&problem,current,0)!=CR_SUCCESS) { state.error=StageUnknown; return state; }
    state.started=(flags & DN_STARTED) && !(flags & DN_HAS_PROBLEM) && !problem;
    state.error=findMonitor(current,state);
    if (problem) {
        state.error=problemExit(current,problem);
        if (!state.error) state.error=StageUnknown;
    }
    else if (!state.bound) state.error=inf.empty() || node.unbound() ? MissingDriver : IdentityMismatch;
    else if (!state.started) state.error=NoOutput;
    return state;
}

// Caller holds the same machine-wide lock across staging, binding and activation.
int installPersistent(const std::wstring& inf) {
    using namespace persistent_display;
    if (inf.empty()) return MissingDriver;
    Node node;
    if (int error=node.open()) return error;
    const bool fresh=!node.exists;
    if (!fresh && !node.owned()) return IdentityMismatch;
    if (otherAdapter(inf)) return AdapterBusy;
    if (!fresh) {
        const auto current=persistentStatus(inf);
        // Never re-install a bound driver to clear a PnP problem. Only finish
        // a previous registration if the driver property is provably absent.
        if (!current.present || !current.owned) return current.error ? current.error : StageUnknown;
        if (current.bound) return current.error;
        if (!node.unbound()) return IdentityMismatch;
        if (current.error!=MissingDriver && ((current.error>>16)&0xff)!=CM_PROB_FAILED_INSTALL) return current.error;
    }

    // stagedDriver supplies the basename. Pin and re-check the published INF
    // before registering anything; never accept paths or search additional INFs.
    if (inf.size()<8 || _wcsnicmp(inf.c_str(),L"oem",3) || inf.find_first_not_of(L"0123456789",3)!=inf.size()-4 ||
        _wcsicmp(inf.c_str()+inf.size()-4,L".inf")) return PackagePathError;
    wchar_t windows[MAX_PATH]{};
    const UINT length=GetWindowsDirectoryW(windows,MAX_PATH);
    if (!length || length>=MAX_PATH) return PackagePathError;
    const auto path=std::wstring(windows)+L"\\INF\\"+inf;
    Handle pin(CreateFileW(path.c_str(),GENERIC_READ,FILE_SHARE_READ,nullptr,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT,nullptr));
    if (pin.value==INVALID_HANDLE_VALUE || !matchesFile(pin.value,package[0])) return MissingDriver;
    if (fresh) {
        if (int error=node.create()) return error;
    }
    const int result=node.bind(inf,path.c_str());
    if (result==RestartPending) return result;
    if (result!=Ok) {
        const auto state=persistentStatus(inf);
        const bool problem=(state.error>>24)==0x50 || (state.error>>24)==0x51;
        if (problem && ((state.error>>16)&0xff)==CM_PROB_NEED_RESTART) return state.error;
        if (fresh && state.owned && result!=IdentityMismatch) {
            if (int rollback=node.remove(inf)) return rollback;
        }
        return problem && result==CreateFailed ? state.error : result;
    }

    // The adapter starts with zero monitors. Activation is a separate step.
    return Ok;
}

int removePersistent(const std::wstring& inf,bool legacy=false) {
    using namespace persistent_display;
    Handle guard(CreateMutexW(nullptr,FALSE,lockName));
    if (!guard.value || GetLastError()==ERROR_ALREADY_EXISTS) return AdapterBusy;
    Node node;
    if (int error=node.open()) return error;
    return node.exists ? node.remove(inf,legacy) : Ok;
}
