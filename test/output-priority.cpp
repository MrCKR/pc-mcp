#include "../native/capture_route.h"
#include <cassert>
#include <cstdio>

int main() {
    const int reboot=deviceProblemExit(14,0);
    assert(rememberDeviceProblem(7,reboot)==reboot);
    assert(rememberDeviceProblem(reboot,deviceProblemExit(31,0xc0000001UL))==reboot);
    assert(rememberDeviceProblem(7,0)==7);
    assert(deviceProblemExit(31,0xc0000001UL)==0x511f0001);
    assert(deviceProblemExit(31,0)==0x501f0000);
    assert(deviceProblemExit(31,0xc0121234UL)==0x501f0000);
    assert(deviceProblemExit(0,0xc0000001UL)==0);
    assert(deviceProblemExit(999,0)==0);
    RemoteOutputs rdpOnly{};
    assert(!rdpOnly.onlyRemote() && !rdpOnly.ready());
    rdpOnly.add(MonitorOwner::Rdp);
    assert(rdpOnly.onlyRemote() && !rdpOnly.ready());
    auto visible=rdpOnly;
    visible.add(MonitorOwner::Temporary);
    assert(!visible.onlyRemote() && visible.ready());
    for(auto extra:{MonitorOwner::Other,MonitorOwner::Unknown}) {
        auto blocked=rdpOnly;blocked.add(extra);assert(!blocked.onlyRemote());
        auto unsafe=visible;unsafe.add(extra);assert(!unsafe.ready());
    }
    visible.add(MonitorOwner::Temporary);assert(!visible.ready());
    VisibleOutput rdp{L"display1",{0,0,1920,1080},true,true,true};
    VisibleOutput vdd{L"display2",{-1600,0,0,900},false,true,false};
    VisibleOutput local{L"display3",{1920,0,3840,1080},false,false,false};
    assert(remoteAdapterId(L"SWD\\RemoteDisplayEnum\\RDPIDD"));
    assert(remoteAdapterId(L"ROOT\\RDPIDD\\0000"));
    assert(!remoteAdapterId(L"ROOT\\RDP-other"));
    assert(!virtualAdapterId(L"SWD\\RemoteDisplayEnum\\RDPIDD"));
    assert(virtualAdapterId(L"ROOT\\MttVDD"));
    assert(virtualAdapterId(L"ROOT\\PC_MCP_VDD\\0000"));
    assert(!virtualAdapterId(L"ROOT\\PC_MCP_VDD_FAKE\\0000"));
    assert(virtualAdapterId(L"swd\\PcMcpDisplay\\TemporaryMonitor"));
    assert(!virtualAdapterId(L"Root\\MttVDD-other"));
    assert(virtualAdapterId(L"usbmmIdd"));
    assert(virtualAdapterId(L"ROOT\\USBMMIDD\\0000"));
    assert(!virtualAdapterId(L"usbmmIdd-alt"));
    assert(chooseOutput({rdp},true,true,true).route=="rdp");
    assert(chooseOutput({rdp},true,false,true).route=="rdp");
    for (bool known:{true,false}) {
        auto first=chooseOutput({rdp,vdd},true,known,true);
        auto reversed=chooseOutput({vdd,rdp},true,known,true);
        assert(first.route=="virtual" && EqualRect(&first.preferred,&vdd.bounds));
        assert(reversed.route=="virtual" && EqualRect(&reversed.preferred,&vdd.bounds));
    }
    auto explicitArea=chooseOutput({rdp,vdd},true,true,false);
    assert(explicitArea.route=="mixed" && IsRectEmpty(&explicitArea.preferred));
    assert(chooseOutput({rdp},true,true,false).route=="rdp");
    assert(chooseOutput({vdd},true,true,false).route=="virtual");
    assert(chooseOutput({local,vdd},false,true,true).route=="mixed");
    assert(chooseOutput({local},false,true,true).route=="desktop");
    assert(chooseOutput({local},false,false,true).route=="unknown");
    vdd.bounds={};
    assert(chooseOutput({rdp,vdd},true,true,true).route=="rdp");
    std::puts("OK: independent VDD before RDP, RDP not a VDD, stable order, explicit targets, negative origin and local outputs");
}
