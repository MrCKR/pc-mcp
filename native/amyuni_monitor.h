#pragma once

// Amyuni USBMMIDD v2: a started adapter is not itself a monitor. Only use
// the add operation, never a global "remove last monitor" operation. The
// latter cannot distinguish a screen added by a different controller.
namespace amyuni {
inline bool eligible(const PersistentStatus& s) {
    return s.present && s.owned && !s.legacy && s.bound && s.started &&
        s.adapter && !s.monitor && !s.healthy && !s.error;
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
            if(++stable==21) return Ok; // 5 s, spanning post-install PnP resets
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
} // namespace amyuni
