// Private, inherited anonymous pipes only. No listener, shell, display
// installation or update path. All state stays on this one request thread.
#define _WIN32_WINNT 0x0A00
#include "pipe_output.h"
#include <nlohmann/json.hpp>
#include <string>
#include <cstdint>

extern "C" int pcmcp_automation_request(const char*,size_t);
extern "C" int pcmcp_capture(int,const char* const*);
extern "C" int pcmcp_display(int,const wchar_t* const*,PCWSTR);
void enableAutomationCache() noexcept;
void enableDxgiCache() noexcept;
void enableWgcCache() noexcept;
void resetAutomationCache() noexcept;
void resetDxgiCache() noexcept;
void resetWgcCache() noexcept;

namespace {
using J=nlohmann::json;
bool readExact(HANDLE in,void* data,size_t n){
    auto dst=static_cast<unsigned char*>(data);
    while(n){
        DWORD got=0;
        if(!ReadFile(in,dst,static_cast<DWORD>(std::min<size_t>(n,65536)),&got,nullptr)||!got)return false;
        dst+=got;n-=got;
    }
    return true;
}
void clearCaches() noexcept {
    resetWgcCache();resetDxgiCache();resetAutomationCache();
}
struct Scope {
    explicit Scope(DesktopReply& reply){currentDesktopReply=&reply;}
    ~Scope(){currentDesktopReply=nullptr;}
};
struct Engine {
    std::string lastLayout;
    ~Engine(){clearCaches();}
    void invalidate(){clearCaches();lastLayout.clear();}
    int run(const J& request,DesktopReply& reply){
        Scope scope(reply);
        const auto& args=request.at("args");
        if(!args.is_array()||args.empty()||args.size()>12)return 64;
        for(const auto& a:args)if(!a.is_string()||a.get_ref<const std::string&>().find('\0')!=std::string::npos)return 64;
        const auto& body=request.at("body");
        if(args.size()==2 && args[0]=="--display-helper" && args[1]=="--capture-status" && body.is_null()){
            const wchar_t* fixed[]={L"--display-helper",L"--capture-status"};
            const int code=pcmcp_display(2,fixed,nullptr);
            const auto state=J::parse(reply.out,nullptr,false);
            if(code || !state.is_object() || !state.value("active",false) || !state.value("unlocked",false))invalidate();
            return code;
        }
        if(args.size()==1 && args[0]=="--automation" && body.is_object()){
            const auto& name=body.at("name");
            const auto& a=body.at("arguments");
            if(!a.is_object() || (name!="window_app" && name!="gui_action" && name!="clipboard" &&
                name!="capture_target" && name!="pc_use_context"))return 64;
            // Launch uses a separate STA helper. The cached UIA/WGC thread is MTA.
            if(name=="window_app" && a.value("action","")=="launch")return 64;
            const auto payload=body.dump();
            enableAutomationCache();
            return pcmcp_automation_request(payload.data(),payload.size());
        }
        if((args.size()==10||args.size()==12) && args[0]=="--capture" && body.is_null()){
            const auto& backend=args[1];
            if(backend!="dxgi" && backend!="wgc" && backend!="printwindow" && backend!="gdi" && backend!="repaint")return 64;
            const auto identity=args[8].get<std::string>()+":"+args[6].get<std::string>()+":"+args[9].get<std::string>();
            if(identity!=lastLayout){resetDxgiCache();resetWgcCache();lastLayout=identity;}
            enableDxgiCache();enableWgcCache();
            const char* ptrs[12]{};
            for(size_t i=0;i<args.size();++i)ptrs[i]=args[i].get_ref<const std::string&>().c_str();
            return pcmcp_capture(static_cast<int>(args.size()),ptrs);
        }
        return 64;
    }
};
} // namespace

extern "C" int pcmcp_desktop_worker() try {
    const auto in=GetStdHandle(STD_INPUT_HANDLE),out=GetStdHandle(STD_OUTPUT_HANDLE);
    if(GetFileType(in)!=FILE_TYPE_PIPE || GetFileType(out)!=FILE_TYPE_PIPE)return 64;
    if(!SetHandleInformation(in,HANDLE_FLAG_INHERIT,0) || !SetHandleInformation(out,HANDLE_FLAG_INHERIT,0))return 65;
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    Engine engine;
    for(;;){
        // Windows x64: u32 little-endian length, JSON. Reply: i32 exit code,
        // u32 length and the same raw bytes as the one-shot helper.
        uint32_t bytes=0;
        if(!readExact(in,&bytes,sizeof(bytes)))return 0;
        if(!bytes||bytes>64u*1024*1024+4096)return 65;
        std::vector<char> data(bytes);
        if(!readExact(in,data.data(),data.size()))return 65;
        DesktopReply reply;
        int32_t code=64;
        try {
            const auto request=J::parse(data,[](int depth,J::parse_event_t,J&){
                if(depth>128)throw std::runtime_error("depth");return true;
            });
            code=engine.run(request,reply);
        } catch(...){code=64;}
        if(reply.overflow)code=65;
        if(code)engine.invalidate();
        auto& payload=code?reply.err:reply.out;
        if(payload.empty()){
            if(!code)code=65;
            const char* msg=code==64?"INVALID_DESKTOP_REQUEST":"DESKTOP_WORKER_FAILED";
            payload.assign(msg,msg+strlen(msg));
        }
        const uint32_t length=static_cast<uint32_t>(payload.size());
        if(!pipeOutput(&code,sizeof(code)) || !pipeOutput(&length,sizeof(length)) || !pipeOutput(payload.data(),length))return 9;
        if(code==64 || code==65)return code;
    }
} catch(...){return 65;}
