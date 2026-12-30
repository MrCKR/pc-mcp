# PC-MCP 0.2.5 原生版

PC-MCP 使用 Rust 提供 MCP、Web 管理和后台作业，Windows 托盘由 Win32 + Direct2D / DirectWrite 绘制。Windows x64 分发一个 EXE，Linux x86_64 分发一个 ELF。普通运行无需安装 Electron、Node.js、WebView2、.NET、VC++ 运行库或浏览器引擎。只有打开高级 Web 控制台时才使用用户已有的浏览器。

> **权限边界**：连接密码和 OAuth 授权代表程序所用账户的机器操作权限，包括文件、命令和桌面。请用普通账户运行，仅授权可信客户端。默认只绑定本机回环地址，局域网与公网为独立开关。局域网 HTTP 是明文；建议优先复制带 Bearer 请求头的 JSON，避免把含密码的直连网址放入日志、截图或聊天。

## 虚拟显示器默认关闭与按需启停

Windows 虚拟显示器现在**永远默认不开启**（安装驱动后、重启电脑后和仅启动 PC-MCP 时均处于待命关闭状态）。不新增给 AI 的虚拟屏开关工具；仅在本机**确实没有任何物理显示器或其他第三方虚拟显示器**，且 AI 真实调用需要显示输出的桌面操作时，由 PC-MCP 底层自动按需开启（同时放开非管理员进程限制）。连续 10 分钟无桌面操作、检测到其他显示器接入、服务暂停或退出时自动关闭；托盘设置页也提供「关闭虚拟屏」按钮随时主动关闭。详见[虚拟显示器说明](docs/virtual-display.md)。

## 屏保状态和解除工具

Windows `pc_info` 增加 `screensaverActive`，并新增无参数的 `screensaver_dismiss`。它只尝试用一次最小鼠标移动退出普通屏保，然后复查状态；不读取、输入或判断密码，不绕过锁屏或安全桌面。详见[屏保状态说明](docs/screensaver.md)。

这版还保留 `mcp_close`、`mcp_update` 和文件双向传输。MCP 初始化说明和工具描述只描述能力与返回值；行为策略由连接客户端 Agent 和自定义提示词决定，底层文件、认证、系统安全桌面和更新完整性保护仍然有效。

## 远程关闭和更新

远程操作只增加两个工具。`mcp_close` 每次只关闭一个开关，`mcp_update` 只使用官方稳定版。**远程更改需要已认证的 HTTP/SSE 会话和单条请求**，不接受通知、批量写入、无会话写入或独立 stdio 写入。只在用户明确授权时调用；不会关闭或重启操作系统。已持有 Shell 权限的客户端仍拥有运行账户的权限，这些工具不是额外的安全隔离层。

| `mcp_close` 参数 | 结果 |
|---|---|
| `{"target":"master"}` | 只关闭总开关，暂停服务但保留局域网网卡与公网模式。在本机托盘或管理页恢复总开关后，按原配置重新启动两个入口。 |
| `{"target":"lan"}` | 仅取消独立局域网绑定，不改变总开关、公网或自定义 `--bind`。 |
| `{"target":"public"}` | 仅关闭公网隧道或反代专用入口，保留首选穿透模式、总开关和局域网设置；不操作外部反代程序。 |

不支持 `all` 或远程打开。已关闭的开关返回 `already_closed`。`accepted` 代表请求已接受：服务端交出响应后延迟约 1 秒应用并保存，**不代表客户端已收到或操作已完成**。期间配置改变或权限失效可使请求取消。关闭当前连接所在的入口会断线，别盲目重试。在有活动作业、未完成传输或其他工具运行时请先完成任务再关停或安装。

| `mcp_update` 参数 | 结果 |
|---|---|
| `{"action":"check"}` | 检查 GitHub 最新正式版，返回当前版本、发布页与可用的官方包链接。 |
| `{"action":"status"}` | 查询当前进程内的远程更新任务状态、进度和错误，不联网，不返回确认编号。 |
| `{"action":"download"}` | Windows x64 后台下载并校验，不安装。 |
| `{"action":"install"}` | Windows x64 使用已校验的缓存，复核当前正式版并重启 PC-MCP。 |
| `{"action":"auto"}` | Windows x64 检查、按需下载、校验、安装并重启；下述临时地址条件除外。 |

在临时公网入口执行安装或自动更新时，`confirmation_required` 表示**本次不会安装**。自动更新可先下载。客户端需向用户说明旧地址可能失效，得到本次单独同意且下载完成后，再在原会话提交 `{"action":"install","confirmation_id":"本次返回的编号"}`。编号 5 分钟有效，一次使用，绑定会话、连接、版本和摘要，不能公开。已失效请重新请求确认。服务端校验编号，但无法独立验证操作者是否真的询问了用户；客户端不得自动代答。启用 Quick 且无法排除转发时会保守地要求确认，独立局域网入口除外。Linux 只提供 `check` 和 `status`，请按发布说明手动安装。

重启会中断连接，完成与否请在重新连接后核实版本。临时域名可能改变。工具不接受自定义下载链接、文件路径或版本。旧版本需要先通过托盘或手动升级到 0.2.3，再重新连接客户端并刷新工具列表。

## 公网地址就绪检测

适用于 Cloudflare 临时和固定隧道、Pinggy、ngrok、Tailscale Funnel 和自定义反代。**隧道注册不等于可以连接。** 托盘和 Web 管理页只在当前电脑通过自己的公网 MCP 地址收到本进程的一次性响应后才显示「已连通」和复制按钮。验证期间公网可能已经开放，已有连接与局域网入口不受此显示条件影响。

- **解析中 → 验证中 → 已连通**：使用本机 DNS，按公网域名验证 HTTPS 证书，向完整 MCP 路径发送不带密码、令牌或 Cookie 的匿名 `POST`。预期收到 `401` 和本次挑战对应的独立响应；登录页面、单纯的 `401`、重定向或指向另一台电脑均不算通过。不会修改 DNS、跳过证书验证或将地址发送给外部检测网站。
- **待重试**：显示原因，按 2、4、8、15、30 秒间隔重试，之后最多每 30 秒一次。等待 DNS 不会反复申请新地址。更改 MCP 路径会原地重验，重连、关闭或暂停会取消旧检测。通过后不持续轮询。这是从服务端所在网络进行的检测，不能保证所有客户端的 DNS 缓存都已更新。
- **反向代理**：请将带路径前缀的请求正确转发至专用监听端口，保留请求头 `X-PC-MCP-Probe`、响应头 `X-PC-MCP-Proof` 和原始 `401` 状态。屏蔽匿名请求、改写 `401`、禁止回流或必须走出站代理的网络可能无法完成验证。配置修复后可以点「重新验证」，不重启外部反向代理。公网使用 HTTPS，明文探测仅限已配置的回环测试地址。

## 工作区双向传输

只需要在**远端**运行新版 PC-MCP。AI 使用 `fs_transfer` 申请单文件任务，再用本机已有 HTTP 能力上传或下载。文件字节不进入模型对话，不需要本机安装 PC-MCP、开端口或提供网盘链接。支持 4 MiB 分块、同会话断点续传、SHA-256 校验、取消与防覆盖。升级后重新连接并刷新工具列表。详见[双向传输示例和安全边界](docs/file-transfer.md)。

## 下载稳定版 v0.2.5

[Windows x64 托盘版](https://github.com/MrCKR/pc-mcp/releases/download/v0.2.5/PC-MCP-0.2.5-x64.exe) · [Linux x86_64 无界面版](https://github.com/MrCKR/pc-mcp/releases/download/v0.2.5/pc-mcp-0.2.5-linux-x86_64) · [SHA-256 校验清单](https://github.com/MrCKR/pc-mcp/releases/download/v0.2.5/SHA256SUMS.txt) · [发布说明](https://github.com/MrCKR/pc-mcp/releases/tag/v0.2.5)

从 0.1.x 升级前，请备份配置并退出旧程序。0.2.0 不再使用 Electron、Node.js 启动器或旧版 Linux 安装脚本；使用 stdio 或系统服务时，请把命令改为新程序的实际路径，并刷新 MCP 工具列表。

## 使用与迁移

- Windows：退出旧程序后双击下载的 EXE。点击托盘图标打开面板，主开关控制所有入口，两个标签分别管理局域网和公网。点击齿轮可复制本机配置、检查更新、查看显示设备状态、切换登录启动；「高级设置与调用记录」在默认浏览器打开本机管理页。窗口关闭按钮只收起面板，选「退出」停止服务。
- Linux：赋予下载文件执行权限后用 `--serve` 启动。需要常驻时可由现有进程管理器启动；程序不自动安装系统服务。另开一个终端执行 `--status` 查看本机连接密码（勿在录屏或公开日志中执行）。服务器管理页仅在本机开放；远程维护使用受信任的 SSH 端口转发到回环地址。
- 点击托盘面板或 Web 主页的「名称」，可一起编辑**名称、描述、提示词**。名称必填；描述和提示词可留空或清除。保存后客户端重新连接即可收到新内容，不需要重启服务。旧配置保留原名称和提示词。描述和提示词会发送给已连接的客户端，请勿填写密钥。提示词不是权限控制。
- 默认管理页 `http://127.0.0.1:17880/__admin/`，默认 MCP 端点 `http://127.0.0.1:17880/mcp`。暂停后仍允许登录本机管理页恢复。新用户首次启动使用随机密码。双击已有原生实例时复用当前托盘；`--hidden` 隐藏启动，`--stdio` 直接使用标准输入输出，`--help` 查看命令。
- 配置位置沿用 Windows `%APPDATA%\pc-mcp` 或 Linux `~/.pc-mcp`，可用 `PC_MCP_DATA_DIR` 隔离测试。保留 `settings.json` 和 `oauth.json`，首次试用前建议备份。旧版已开启的局域网、公网或外部服务配置可能在启动后恢复。不要让两个版本同时使用一个目录。旧版 stdio 桥接、登录启动和系统服务不会自动替换为新程序，切换后应重新复制配置、重新设定启动项。回退时退出新版，用原版程序及原配置备份恢复。
- 独立程序会创建配置文件、文件锁和按需缓存。**单文件分发不意味着零写盘**。打包不包含用户数据、第三方穿透客户端、开发工具或语言运行环境。

## 功能范围

- MCP Streamable HTTP、旧式 HTTP+SSE 和 stdio。协议版本 `2025-06-18`、`2025-03-26`、`2024-11-05`。支持固定密钥、可选查询参数、OAuth 动态注册及 S256 PKCE 授权。未登记的 OAuth 回调会被拒绝，刷新令牌一次性轮换。CLI stdio 和 HTTP 的作业表彼此独立；每个 stdio 请求（包括同一批次中的下一项）都会重新读取暂停状态。
- 候选版 Linux 13 个工具：`pc_info`、`fs_read`、`fs_write`、`fs_edit`、`fs_list`、`fs_ops`、`fs_search`、`fs_download`、`fs_transfer`、`shell_exec`、`job_manage`、`mcp_close`、`mcp_update`。Windows 增加 `screen_capture`、`window_app`、`gui_action`、`clipboard`、`screensaver_dismiss`，共 18 个。`fs_transfer` 的数据服务需要已初始化的 HTTP 或 SSE 会话，独立 stdio 不启动监听端口。工具定义见 `rust/tools.json`。可在高级设置中聚合用户已安装的外部 stdio MCP 服务。文件冲突保护使用 `expected_sha256`（不存在时为 `missing`），作业支持 `offset` / `stderr_offset` 分开重读。锁限同一服务进程，不阻止其他程序写盘。
- Windows：RC.17 开始，截图、会话预检、窗口和控件操作、剪贴板按需复用同一 EXE 的桌面工作进程，空闲约 30 秒自动退出。应用启动、显卡驱动管理和真屏自检仍使用独立助手。截图支持区域、显示器、指定窗口；DXGI / WGC / GDI 按目标回退，窗口只用 PrintWindow / WGC。锁屏、非活动会话或窗口最小化不强制恢复。`shell_exec` 仍使用用户指定的系统命令解释器。详见[桌面引擎与调用示例](docs/desktop-engine.md)。
- 局域网：仅允许独立私网 IPv4 网卡，接受来自其他 RFC 1918 网段的私网设备，需同一 Key，不开放管理台或 OAuth。网卡、IP 或掩码变化后不会自动切换到其他地址。公网：Cloudflare Quick/Named、ngrok、Tailscale Funnel、自定义反代。Cloudflare 和 ngrok 按需从官方来源获取并校验，可能需联网；备用 Pinggy 依赖 OpenSSH，Tailscale 需要已安装并登录。自定义反向代理只转发到专用回环入口（默认 17881），不要指向管理端口。
- **虚拟显示器（可选，Windows 10 2004 / Build 19041 以上的 x64 系统）**：设置 → 安装虚拟显示器，阅读提示并完成 Windows 授权。使用 Amyuni Technologies 的 USBMMIDD v2，默认 1920 × 1080。**免费版许可说明可能弹出不受厂商控制的广告页面**。不会安装 RustDesk、添加远控服务、修改登录方式或打开防火墙端口。正常运行 PC-MCP 不会自动安装驱动。
- 安装助手复用匹配的签名包或先暂存内置包，绑定本程序的固定设备，按需请求添加一台监视器，等待其稳定。退出程序不主动移除设备。若托盘和服务开关开启，普通权限托盘在本地解锁且多次确认无屏时，可为已安装的本程序设备尝试恢复监视器，不重复安装、不循环请求。没有常驻系统服务，不保证未登录时自动建屏。卸载只移除已核实归属的设备，保留驱动包。
- **只读状态**：`pc_info` 使用 `{"action":"display_status"}` 只读查看。`staged` 只表示驱动包；`deviceOwned`、`driverBound`、`driverStarted`、`monitorPresent` 分别表示专属设备、已绑定、已启动、子监视器在场。`independentOutput` 与 `verified` 分别表示独立本地显示路径和本次路径的两帧验证。设备不是登录桌面，安装设备不会自动登录或解锁 Windows。详见[虚拟显示器使用说明](docs/virtual-display.md)。
- **真屏自检**：系统提供本程序唯一的本地虚拟输出且桌面已解锁、空闲时，普通权限托盘助手自动用 DXGI 或 WGC 检查 96×24 区域的两组随机色块与私有控件响应。不保存画面，不发送全局键鼠。不在 RDP 或未登录时假报验证成功。
- **虚拟屏优先于 RDP**：当同一活动远程会话能枚举到独立虚拟显示器，默认截取该虚拟屏；若有多块，优先主屏，其次按设备名稳定选择。指定窗口、显示器编号、区域始终优先。本地非 RDP 多屏默认仍截整个桌面。可用 `--display-helper --status` 只读查看 `rdpDemand`：`rdp-only` 为仅 RDP，`existing` 为现有虚拟屏，`shared-or-unknown`、`other-output`、`physical-or-unknown` 表示无法排除其他用户或显示设备。
- `remote_session: true` 和 `route: "virtual"` 可同时出现。默认虚拟屏截图返回 `virtual_preferred: true`，窗口列表把该屏窗口排在前面。带 `frame_id` 的鼠标请求直接使用返回图片中的整数坐标，不要再次换算；不带时沿用桌面物理坐标：`x = origin_x + 图中横坐标 / scale_x`，`y = origin_y + 图中纵坐标 / scale_y`。若坐标越界、键盘焦点不在所观察的虚拟屏或布局已变化，先重新观察，不把输入重发到 RDP。剪贴板仍属于当前会话。
- **每次截图自动选路**：无需增加调用参数。先判断当前会话，再检查请求实际覆盖的显示目标。`route` 为 `desktop`（优先 DXGI）、`rdp`（WGC → GDI → DXGI → 窗口重绘）、`virtual` / `mixed`（WGC → DXGI → GDI）、`unknown`（仅尝试已枚举的显示器）或 `window`（只取指定窗口）。`backend` 为最终执行的接口，`session_id` 和 `waited_for_output` 标明会话和是否等待过输出。窗口截图无需先找到显示器；指定区域、窗口或显示器绝不自动改成整屏。显示设备变化时应重新发起请求。
- **等待与失败**：截图只观察显示状态，不安装或重建设备。远程会话临时断开时短暂复查，仅在同一会话恢复后继续。`SESSION_DISCONNECTED` 表示当前会话仍不可用。其他会话的屏幕不会被当成原会话返回。
- **PC Use**：窗口列表、控件树和截图共享会话与显示状态检查；剪贴板只依赖已解锁的活动会话。普通输入在排队前确定目标，执行前重新核对；绑定截图的动作在桌面忙时直接拒绝，不排队等待过期。等待显示恢复期间不重放旧输入。若返回 `DESKTOP_CHANGED`、`FRAME_STALE` 或 `WINDOW_OBSCURED`，应重新观察并决定是否继续，不能自动重复点击。
- **图像格式**：`screen_capture` 默认 PNG；可指定 `{"format":"jpeg","quality":85}`，质量 1–100，仅限 JPEG。保存到磁盘的图片与返回图片格式一致。使用 `frame_id` 或 `element_id` 均需同一 MCP 会话，HTTP 客户端应保留 `Mcp-Session-Id`。
- **双屏及多屏**：RC.18 起，非窗口截图元数据 `displays` 列出本次枚举的 `index`、`primary`、物理原点 `x/y` 及尺寸 `width/height`。`display_index` 从 0 开始，不保证 0 是主屏。按编号截屏时另返回本次 `display_index`。布局变动后重新获取编号。默认宽度上限作用于整张拼接图；需要原图请传 `max_width: 0`。

### 画面暂停时操作窗口控件

如果活动 RDP 会话取不到正常帧，`screen_capture` 可以请求可见应用重绘。此时 `backend` 为 `repaint`，`live_monitor_frame` 为 `false`。这不是显示驱动，也不是来自另一会话的屏幕。仅输出请求范围；按窗口前后顺序合成，保护状态不明、窗口遮挡发生变化、空白或无法覆盖完整区域时拒绝该结果。自绘界面、GPU 内容、透明效果不一定能还原。收到重绘图或 RDP 纯色图后，同一 MCP 会话的模拟鼠标键盘输入会被阻止，直到获得正常截图；可继续使用控件操作。

使用 `window_app` 的 `list` 找到目标窗口，再用 `gui_action` 的 `ui_tree` 读取控件。只对 `actions` 中声明支持的操作使用 `element_id`。下面是同一个 MCP 会话中的参数示意，每次执行后重新读树，不能复用上一次的 ID：

```json
{"action":"ui_tree","hwnd":12345}
{"action":"set_value","hwnd":12345,"element_id":"本次树中普通编辑框的引用","text":"整个替换文本"}
{"action":"ui_tree","hwnd":12345}
{"action":"invoke","hwnd":12345,"element_id":"新树中按钮的引用"}
```

这种方式调用 Windows UI Automation，不发送全局按键或鼠标，不访问剪贴板，不模拟桌面像素。密码框不可用。`dispatched` 只表示控件调用已发出；请重读状态验证，超时也不要自动重放。引用最长 30 秒、一次使用，绑定 MCP 会话、原窗口、进程、显示布局与控件身份。HTTP 客户端必须保留初始化时的 `Mcp-Session-Id`。自绘界面可能没有可操作控件。用户最小化的是 RDP 客户端，而不是目标应用窗口；锁屏、断开或安全桌面下仍拒绝操作。不会把控制台里的另一份程序当作原目标。

### 区分设备启动失败与 RDP 暂停渲染

设备能匹配到驱动不等于驱动已正常启动。托盘会显示设备管理器问题码和可用的 NTSTATUS，例如 `Code 31 · 0xC0000001`。用 `pc_info` 的 `display_status` 读取 `driver_error`；不能据此认定某个 Windows 版本不兼容。

RC.16 不再内置 MttVDD 或自动换绑。`driverProvider=amyuni` 表示当前方案，是否已安装看 `devicePresent`/`driverBound`；`legacyDevice=true` 为旧版设备，只能查看和明确卸载，不自动迁移。`displaySupported=false` 时禁止新安装和自动恢复。`restartRequired=true` 时不继续建屏，不自动重启或禁用适配器。若检测到其他程序已使用相同驱动，不接管该设备。

`deviceReady` 要求设备匹配、驱动启动、子监视器存在且 `monitorHealthy=true`。`desktopState` 单独标明当前会话 `local` / `remote` / `locked` / `inactive` / `unknown`。独立运行验收要求本地控制台与运行会话相同，`remote=false`、`independentOutput=true`、`verified=true`；不能将驱动库已安装、重绘图或控件树返回成功当作验收通过。

RDP 的显示配置由远程桌面栈控制，普通控制台虚拟屏不能替代它。客户端最小化时，Windows 可能暂停画面更新。此时不要盲点，优先用窗口列表、指定窗口的控件树或窗口截图。若还原后画面恢复，参阅 [微软的 RDP 最小化排障说明](https://learn.microsoft.com/en-us/troubleshoot/power-platform/power-automate/desktop-flows/ui-automation/uipi-issues#the-rdp-window-is-minimized-during-execution)。这是发起连接一端的设置，程序不会代改。关闭连接或锁定会话与最小化不同。

## 检查更新与下载

Windows 托盘「设置 → 检查更新」只检查 [GitHub 最新正式版](https://github.com/MrCKR/pc-mcp/releases/latest)。本地 RC 包不会被当作线上更新，也不会自动降级。发现更高版本且有可验证的 x64 包时，点击「下载新版」查看进度。校验大小、SHA-256、产品名和版本后，文件保存到配置目录的 `updates` 子目录；「打开目录」可查看。仅下载不会退出程序，也不会自动开始安装。

托盘点击「安装并重启」并确认后才会再次核对线上版本及本地文件、备份和替换程序。请先完成运行中的任务。新更新助手保留原程序路径和启动方式，等新版监听成功（托盘版还需窗口初始化）后再清理本次 `.bak.exe` 和下载缓存。新版提前退出时尝试回滚；未确认但进程仍在运行时不强杀，保留恢复文件。旧版更新助手没有新握手，初次升级只尝试清理有匹配缓存、生成时间、规范名称及已知正式包摘要等证据的单个紧邻版本备份；更早或无法确定归属的备份不自动删除。手动放入 RC 不会扫描删除历史备份。发布摘要不是独立的数字签名；Windows 主程序本身未签名。缺少匹配包或校验信息时只提供发布页。Web 页只能通过浏览器在浏览器所在的设备下载，不代表服务端已下载或校验，不会远程安装。

## 构建与验证

Windows 需要 Rust stable MSVC x64、Visual Studio 2022 Build Tools 的 C++ 工具和 Windows 10/11 SDK（已验证 10.0.26100.0）。在项目根目录运行：

```powershell
pwsh -NoProfile -File scripts/build-native.ps1
python -I -B test/native-smoke.py dist/PC-MCP-0.2.5-x64.exe
python -I -B test/remote-control.py dist/PC-MCP-0.2.5-x64.exe
python -I -B test/public-ready.py dist/PC-MCP-0.2.5-x64.exe
python -I -B test/transfer-smoke.py dist/PC-MCP-0.2.5-x64.exe --large
```

脚本只获取校验固定摘要的构建资源、编译、测试及复制单文件，不装驱动、不删除旧产物、不推送或发布。分开构建时先执行 `scripts/prepare-native.ps1`，再用 `cargo build --locked --release --target x86_64-pc-windows-msvc`。静态 CRT 由 `.cargo/config.toml` 指定。正式发版时同步 `Cargo.toml`、锁文件与 `native/pcmcp.rc` 版本。`test/render-tray.cpp` 使用设定的样例状态在 WIC 内存位图执行真实绘制，不读取用户桌面。

可选执行 `node test/public-ready-ui.cjs`，在模拟 DOM 中验证 Web 状态、复制按钮与过期轮询响应处理。此项仅用于开发测试，用户运行 PC-MCP 无需 Node.js。`test/public-ready.py` 只用本地反代验证，不创建公网隧道；通过 WSL 测试时给 `scripts/smoke-wsl.py` 加 `--readiness` 即可。

**设备回退隔离测试**：在 VS x64 开发者命令行中执行以下命令。测试编译生产版的卸载判断，但把枚举、读取标记和卸载操作替换成内存对象。若依赖表出现 SetupAPI、NewDev 或 CfgMgr32，请停止，不要运行。测试不访问真实设备，不是实际卸载验收。

```cmd
cl /nologo /EHsc /std:c++17 /permissive- /MT /utf-8 /DUNICODE /D_UNICODE /DNOMINMAX /Fo:target\pnp-rollback.obj /Fe:target\pnp-rollback.exe test\pnp-rollback.cpp
dumpbin /dependents target\pnp-rollback.exe
target\pnp-rollback.exe
```

Windows 可选验收：将 `test/capture-fixture.cpp` 编译为独立测试程序（链接 user32、gdi32），用带 Pillow 的 Python 运行 `python test/capture-route.py <PC-MCP路径> <测试程序路径>`。该测试通过 stdio 核对自建离屏窗口的蓝绿像素，并通过 stdio 与本机回环 HTTP 验证填写编辑框、调用按钮、拒绝跨会话调用及重放，不读取其他窗口内容。

Linux 原生构建需要 Rust、C 编译工具、musl 标准库及对应 C 工具链。测试用 Python 3.11+，运行时不需要 Python：

```sh
cargo test --locked --target x86_64-unknown-linux-musl
cargo build --locked --release --target x86_64-unknown-linux-musl
python3 -I -B test/native-smoke.py target/x86_64-unknown-linux-musl/release/pc-mcp
python3 -I -B test/public-ready.py target/x86_64-unknown-linux-musl/release/pc-mcp
python3 -I -B test/remote-control.py target/x86_64-unknown-linux-musl/release/pc-mcp
```

也可从 Windows 使用项目本地 Zig 和匹配的 Rust musl sysroot 交叉构建（`scripts/check-musl.ps1 -Action build -Release`），用 `scripts/smoke-wsl.py` 在指定 WSL 测试环境运行黑盒测试。测试使用临时配置、高位随机端口和回环连接，不进行真实的驱动安装、桌面输入、在线替换或公网隧道创建。

## 第三方组件

- Windows x64 版包含 [Amyuni Technologies Inc.](https://www.amyuni.com/) 的 [USB Mobile Monitor Virtual Display 2.0.0.1](https://www.amyuni.com/downloads/usbmmidd_v2.zip)，Copyright 2014-2021 Amyuni Technologies Inc. 原始 INF、CAT、x64 DLL 及许可文件保持不变，不包含第三方安装器。独立实现控制逻辑，行为参考 [RustDesk 1.5.5](https://github.com/rustdesk/rustdesk/blob/1.5.5/src/virtual_display_manager.rs)，不是 RustDesk 分发版。驱动使用原厂许可而非本项目 MIT 许可，允许通过 `--display-helper --license` 查看随包原文。
- [nlohmann/json 3.12.0](https://github.com/nlohmann/json/releases/tag/v3.12.0)，[MIT 声明](native/nlohmann-LICENSE.txt)。
- Windows `--licenses` 可查看这两项许可；Rust 依赖版本见 `Cargo.lock`。
