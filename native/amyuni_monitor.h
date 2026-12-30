#pragma once

// Amyuni USBMMIDD v2: a started adapter is not itself a monitor. Installing the
// adapter leaves zero monitors attached; monitors are attached on demand only
// on our own exclusive adapter and detached when idle, superseded, or closed.
namespace amyuni {
inline bool eligible(const PersistentStatus& s) {
    return s.present && s.owned && !s.legacy && s.bound && s.started &&
        s.adapter && !s.monitor && !s.healthy && !s.error;
}

inline bool removable(const PersistentStatus& s) {
    return s.present && s.owned && !s.legacy && s.bound && s.started &&
        s.adapter && s.monitor && (!s.error || s.error == MonitorFault);
}

// Confirm that our adapter finished starting without attaching any monitor.
template<class Inspect, class Delay>
int waitStarted(Inspect inspect, Delay delay) {
    unsigned stable=0;
    DEVINST id=0;
    int pending=NoOutput;
    for(unsigned i=0;i<40;++i) {
        const auto s=inspect();
        if(s.error && s.error!=NoOutput) return s.error;
        if(!s.present || !s.owned || !s.adapter || s.legacy || !s.bound || (id && id!=s.adapter)) return IdentityMismatch;
        id=s.adapter;
        if(s.started && !s.error) {
            if(++stable==4) return Ok;
        } else {
            stable=0;
            if(s.error) pending=s.error;
        }
        if(i+1<40) delay();
    }
    return pending;
}

// An interface may arrive after the adapter. Retry discovery, not the IOCTL.
// Require the child to stay healthy before returning success. A transient
// child or a failed request never authorizes another add in this attempt.
template<class Inspect, class Add, class Delay>
int ensureMonitor(Inspect inspect, Add add, Delay delay) {
    bool sent=false,seen=false;
    unsigned stable=0,empty=0;
    DEVINST id=0;
    int pending=MonitorTimeout;
    for(unsigned i=0;i<60;++i) {
        const auto s=inspect();
        if(s.error && s.error!=NoOutput && s.error!=MonitorFault) return s.error;
        if(!s.present || !s.owned || !s.adapter || s.legacy || !s.bound || (id && id!=s.adapter)) return IdentityMismatch;
        id=s.adapter;
        seen|=s.monitor;
        if(s.started && s.monitor && s.healthy && !s.error) {
            if(++stable==10) return Ok; // 2.5 s, spanning PnP enumeration settle
        } else {
            stable=0;
            if(s.error)pending=s.error;
        }
        if(!eligible(s)) empty=0;
        else if(!sent && !seen && ++empty>=3) {
            const int rc=add(id);
            if(rc==InterfaceUnavailable) pending=rc;
            else if(rc!=Ok) return rc;
            else { sent=true; pending=MonitorTimeout; }
        }
        if(i+1<60)delay();
    }
    return pending;
}

// Detach the monitor from our own exclusive adapter while keeping the driver
// and adapter bound in standby. Never retry the IOCTL in the same attempt.
template<class Inspect, class Remove, class Delay>
int removeMonitor(Inspect inspect, Remove remove, Delay delay) {
    bool sent=false;
    unsigned clear=0;
    DEVINST id=0;
    int pending=MonitorTimeout;
    for(unsigned i=0;i<40;++i) {
        const auto s=inspect();
        if(s.error && s.error!=MonitorFault) return s.error;
        if(!s.present || !s.owned || !s.adapter || s.legacy || !s.bound || (id && id!=s.adapter)) return IdentityMismatch;
        id=s.adapter;
        if(s.started && !s.monitor && !s.error) {
            if(!sent || ++clear>=4) return Ok;
        } else {
            clear=0;
            if(s.error) pending=s.error;
        }
        if(!sent && removable(s)) {
            const int rc=remove(id);
            if(rc==InterfaceUnavailable) pending=rc;
            else if(rc!=Ok) return rc;
            else { sent=true; pending=MonitorTimeout; }
        }
        if(i+1<40) delay();
    }
    return pending;
}
} // namespace amyuni
