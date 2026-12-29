#pragma once
// Native EDIT controls own text, IME, selection and accessibility. The dialog
// paints the field surrounds and actions at the current monitor's scale.
struct ProfileForm {
    static constexpr int width=448, height=488, closeId=109;
    struct Field { int id, top, bottom, limit; const wchar_t* label; };
    static constexpr Field fields[] = {
        {101,102,142,64,L"名称"}, {102,186,252,500,L"描述"}, {103,296,414,4000,L"提示词"},
    };
    static constexpr COLORREF surface=RGB(22,22,26), inputBg=RGB(13,13,16), body=RGB(244,244,246),
        soft=RGB(158,158,172), line=RGB(53,53,62), green=RGB(94,224,180), warning=RGB(255,150,146);
    HWND dialog=nullptr;
    int dpi=96;
    HFONT regular=nullptr, smallFont=nullptr, heading=nullptr, strong=nullptr, symbol=nullptr;
    int px(int v) const { return MulDiv(v,dpi,96); }
    RECT rect(int x,int y,int right,int bottom) const {return {px(x),px(y),px(right),px(bottom)};}
    ~ProfileForm() {for (auto f : {regular,smallFont,heading,strong,symbol}) if (f) DeleteObject(f);}
    HFONT font(int size,int weight=FW_NORMAL,const wchar_t* family=L"Microsoft YaHei UI") const {
        return CreateFontW(-px(size),0,0,0,weight,FALSE,FALSE,FALSE,DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,CLIP_DEFAULT_PRECIS,CLEARTYPE_QUALITY,DEFAULT_PITCH,family);
    }
    void place(int id,RECT r,HFONT f) {
        auto child=GetDlgItem(dialog,id);
        MoveWindow(child,r.left,r.top,r.right-r.left,r.bottom-r.top,FALSE);
        SendMessageW(child,WM_SETFONT,reinterpret_cast<WPARAM>(f),FALSE);
    }
    void layout(RECT anchor,int requestedDpi) {
        MONITORINFO monitor{}; monitor.cbSize=sizeof(monitor);
        GetMonitorInfoW(MonitorFromRect(&anchor,MONITOR_DEFAULTTONEAREST),&monitor);
        const RECT& area=monitor.rcWork;
        const int availableW=area.right-area.left-16, availableH=area.bottom-area.top-16;
        dpi=std::max(64,std::min({requestedDpi,availableW*96/width,availableH*96/height}));
        const int w=px(width), h=px(height);
        const int x=std::max<int>(area.left+8,std::min<int>(area.right-8-w,(anchor.left+anchor.right-w)/2));
        const int y=std::max<int>(area.top+8,std::min<int>(area.bottom-8-h,(anchor.top+anchor.bottom-h)/2));
        SetWindowPos(dialog,nullptr,x,y,w,h,SWP_NOZORDER|SWP_NOACTIVATE);
        HRGN clip=CreateRoundRectRgn(0,0,w+1,h+1,px(26),px(26));
        if(clip && !SetWindowRgn(dialog,clip,FALSE)) DeleteObject(clip);
        HFONT old[]={regular,smallFont,heading,strong,symbol};
        regular=font(14); smallFont=font(12); heading=font(17,FW_BOLD); strong=font(13,FW_SEMIBOLD);
        symbol=font(18,FW_NORMAL,L"Segoe MDL2 Assets");
        for(auto f:fields){
            place(f.id+10,rect(23,f.top-25,23+(f.id==103?43:30),f.top-5),strong);
            place(f.id,rect(35,f.top+10,width-35,f.bottom-8),regular);
            SendDlgItemMessageW(dialog,f.id,EM_SETMARGINS,EC_LEFTMARGIN|EC_RIGHTMARGIN,0);
        }
        place(IDCANCEL,rect(260,438,336,472),strong);
        place(IDOK,rect(346,438,426,472),strong);
        place(closeId,rect(396,18,428,50),symbol);
        for(auto f:old) if(f) DeleteObject(f);
        RedrawWindow(dialog,nullptr,nullptr,RDW_INVALIDATE|RDW_ALLCHILDREN);
    }
    bool init(HWND parent,const W& name,const W& description,const W& instructions) {
        dialog=parent;
        auto add=[&](int id,PCWSTR cls,PCWSTR title,DWORD style){
            return CreateWindowExW(0,cls,title,WS_CHILD|WS_VISIBLE|style,0,0,0,0,dialog,
                reinterpret_cast<HMENU>(INT_PTR(id)),GetModuleHandleW(nullptr),nullptr);
        };
        for(auto f:fields){
            if(!add(f.id+10,L"STATIC",f.label,SS_LEFT|SS_CENTERIMAGE)) return false;
            // Use the same text layout for all edits. Name has one row and
            // scrolls horizontally; only the two larger fields accept Enter.
            auto style=ES_MULTILINE|(f.id==101?ES_AUTOHSCROLL:ES_WANTRETURN|ES_AUTOVSCROLL);
            auto edit=add(f.id,L"EDIT",L"",WS_TABSTOP|style);
            if(!edit) return false;
            SendMessageW(edit,EM_SETLIMITTEXT,2*f.limit,0);
        }
        if(!add(IDCANCEL,L"BUTTON",L"取消",WS_TABSTOP|BS_OWNERDRAW) ||
           !add(IDOK,L"BUTTON",L"保存",WS_TABSTOP|BS_OWNERDRAW) ||
           !add(closeId,L"BUTTON",L"关闭",BS_OWNERDRAW)) return false;
        HWND owner=GetWindow(dialog,GW_OWNER);
        RECT anchor{};GetWindowRect(owner?owner:dialog,&anchor);
        layout(anchor,GetDpiForWindow(owner?owner:dialog));
        // Setting the text before the edit has a width can leave a single-line
        // edit scrolled past the first character until the next keypress.
        SetDlgItemTextW(dialog,101,name.c_str());
        SetDlgItemTextW(dialog,102,description.c_str());
        SetDlgItemTextW(dialog,103,instructions.c_str());
        return true;
    }
    static void roundBox(HDC dc,RECT r,int radius,COLORREF fill,COLORREF edge) {
        auto oldBrush=SelectObject(dc,GetStockObject(DC_BRUSH));
        auto oldPen=SelectObject(dc,GetStockObject(DC_PEN));
        SetDCBrushColor(dc,fill);SetDCPenColor(dc,edge);
        RoundRect(dc,r.left,r.top,r.right,r.bottom,radius*2,radius*2);
        SelectObject(dc,oldPen);SelectObject(dc,oldBrush);
    }
    static void label(HDC dc,HFONT f,const W& value,RECT area,COLORREF color,UINT align=DT_LEFT) {
        auto old=SelectObject(dc,f);SetTextColor(dc,color);SetBkMode(dc,TRANSPARENT);
        DrawTextW(dc,value.c_str(),-1,&area,DT_NOPREFIX|DT_SINGLELINE|DT_VCENTER|align);
        SelectObject(dc,old);
    }
    static int count(HWND edit) {
        W value(GetWindowTextLengthW(edit)+1,L'\0');
        value.resize(GetWindowTextW(edit,value.data(),static_cast<int>(value.size())));
        return static_cast<int>(std::count_if(value.begin(),value.end(),[](wchar_t c){
            return c!=L'\r' && (c<0xdc00 || c>0xdfff);
        }));
    }
    void paint(HDC dc) const {
        roundBox(dc,rect(0,0,width,height),px(13),surface,RGB(64,64,74));
        roundBox(dc,rect(22,16,60,54),px(10),RGB(19,51,44),RGB(31,78,64));
        label(dc,symbol,L"\xE7F4",rect(22,15,60,55),green,DT_CENTER);
        label(dc,heading,L"编辑 MCP 信息",rect(72,9,380,37),body);
        label(dc,smallFont,L"客户端重新连接后生效",rect(72,35,380,56),soft);
        for(auto f:fields){
            auto edit=GetDlgItem(dialog,f.id);
            int used=count(edit);
            if(f.id!=101) label(dc,smallFont,L"选填",rect(f.id==102?59:72,f.top-25,130,f.top-5),soft);
            label(dc,smallFont,std::to_wstring(used)+L" / "+std::to_wstring(f.limit),
                  rect(300,f.top-25,425,f.top-5),used>f.limit?warning:soft,DT_RIGHT);
            const bool active=GetFocus()==edit;
            roundBox(dc,rect(22,f.top,426,f.bottom),px(8),inputBg,used>f.limit?warning:active?green:line);
        }
        label(dc,smallFont,L"请勿填写密码或密钥",rect(23,438,244,472),soft);
    }
    void button(const DRAWITEMSTRUCT& b) const {
        const bool primary=b.CtlID==IDOK, close=b.CtlID==closeId;
        const bool down=(b.itemState&ODS_SELECTED)!=0;
        const auto fill=primary?(down?RGB(72,199,156):green):down?line:close?surface:RGB(37,37,44);
        SetDCBrushColor(b.hDC,surface);
        FillRect(b.hDC,&b.rcItem,static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
        roundBox(b.hDC,b.rcItem,px(8),fill,primary||close?fill:line);
        label(b.hDC,close?symbol:strong,close?L"\xE711":primary?L"保存":L"取消",b.rcItem,
              primary?RGB(9,35,26):close?soft:body,DT_CENTER);
        if((b.itemState&ODS_FOCUS) && !(b.itemState&ODS_NOFOCUSRECT)) {
            RECT r=b.rcItem;InflateRect(&r,-px(4),-px(4));DrawFocusRect(b.hDC,&r);
        }
    }
};
