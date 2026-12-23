# PC-MCP

无沙盒限制、零门槛配置的通用个人电脑控制 MCP 软件（Windows 右下角系统托盘小窗口应用）。

连接即解锁全盘文件读写编辑、自动防超时后台终端、实时屏幕截图、窗口控制、Windows UIAutomation 控件树与键鼠操作、系统剪贴板以及外部 `stdio` MCP 聚合挂载。同时兼容 **Gemini Web**、**Claude Web / App**、**ChatGPT Web**、**Cursor**、**Claude Desktop**、**Windsurf**、**Claude Code**、**Codex** 等所有主流客户端。

## 一键打包与发布

```powershell
# 一键运行测试并打包 Windows 单文件版 (PC-MCP-<version>-x64.exe) + Linux 无依赖发行包 (.tar.gz) 到 dist/
pnpm run build

# 一键打包并自动打 Tag、推送到 GitHub Releases（需已登录 gh CLI）
pnpm run release
```

> 配置、授权凭证与本机 `stdio` 运行时自动持久化在 `%APPDATA%\pc-mcp\`（Linux 为 `~/.pc-mcp/`），单文件 `.exe` 随意移动或覆盖升级均不会丢失配置。

## 快速启动（开发态）

```powershell
# 启动右下角系统托盘小窗口应用
pnpm start
# 或直接双击目录内的 Start-PC-MCP.vbs（无黑框静默驻留托盘）

# 仅命令行后台服务模式
pnpm run serve

# 本机 stdio MCP 直连模式（供本机客户端直接调用）
pnpm run stdio

# 运行端到端自动化测试
pnpm test
```

## 无图形 Linux 服务器 / VPS / NAS / WSL 一键部署

核心服务端**零第三方 npm 依赖**（无需在服务器上下载安装 Electron，仅需 Node.js >= 20）：

```bash
# 1. 上传或克隆项目到服务器后，一行脚本自动下载 cloudflared、注册 systemd 开机自启并输出公网地址与连接密码：
bash install-linux.sh

# 2. 常用终端管理命令：
pc-mcp status                                                    # 查看当前运行状态、公网 MCP URL 与连接密码
pc-mcp set --name "香港服务器" --key "MyPassword123"             # 修改机器识别名或连接密码
pc-mcp tunnel quick                                              # 切换为免域名临时公网隧道
pc-mcp tunnel named linux.example.com                            # 一键登录并绑定 Cloudflare 固定域名
pc-mcp tunnel ngrok --token <TOKEN> --domain xxx.ngrok-free.app  # 自动下载 Linux ngrok 并绑定免费永久域名
pc-mcp tunnel tailscale                                          # 启用 Tailscale Funnel 永久公网域名
pc-mcp service status                                            # 查看 systemd 守护进程状态（支持 restart / logs / uninstall）
```

- **内置 Web 管理面板**：无图形环境下同样可用浏览器打开 `http://服务器IP:17880/__admin`（或通过已连通的公网域名 `/__admin`），输入连接密码即可使用与 Windows 托盘完全一致的可视化配置界面。
- **无图形工具集自适应**：在无桌面 Linux 下自动隐藏 4 项 Windows 桌面 GUI 工具，向 AI 暴露 `pc_info`（含 `df` 磁盘挂载容量）、全盘 `fs_*` 读写编辑与 `ripgrep` 搜索、无限制 `bash` 终端与防 60 秒超时后台任务 `job_manage` 及外部 `stdio` MCP 扩展。

## 核心特性

1. **零限制全机直通（无两阶段激活、无目录白名单、无文件大小上限）**
   - `pc_info`：电脑配置、磁盘空间、网络 IP、进程列表与查杀
   - `fs_read` / `fs_write` / `fs_edit` / `fs_list` / `fs_ops` / `fs_search` / `fs_download`：全盘文件读写、图片原生多模态返回、精确文本替换、内置 `ripgrep` 极速搜索、URL 直下落盘
   - `shell_exec` + `job_manage`：PowerShell / CMD / Bash 无限制执行；超过 `wait_ms`（默认 25 秒）**不强杀进程**，自动无缝转入后台返回 `job_id`，彻底规避网页端 AI 60 秒 HTTP 超时断连
   - `screen_capture` / `window_app` / `gui_action` / `clipboard`：DPI 感知物理像素全屏/窗口截图、窗口前置/缩放/启动程序、Windows UI Automation 控件树识别、Unicode 中文打字与快捷键、剪贴板图文读写
2. **极简一页式配置**
   - **固定连接密码**：OAuth 2.1（PKCE + DCR，供 Gemini / Claude / ChatGPT 网页与手机端授权）与 `Bearer <密码>` / `?key=<密码>` 共用同一个固定连接密码，无需反复生成临时配对码。
   - **双协议 + Schema 自动清洗**：同一地址同时支持 MCP `Streamable HTTP` 与旧版 `HTTP+SSE`，自动扁平化清洗 JSON Schema。
   - **四种公网穿透方案（均已隔离全局 `config.yml` 冲突，切换选项卡仅预览不中断当前运行隧道）**：
     - **临时免配（Cloudflare Quick Tunnel）**：零账号零域名即开即用。
     - **CF 固定域名（真·一键绑定）**：只需填一个子域名（如 `pc.example.com`）点「一键绑定固定」，自动创建隧道、配置 DNS 并永久生效。
     - **ngrok 免费静态域名（免买域名白嫖永久地址）**：内置一键下载 `ngrok.exe`，填入免费账号送的 1 个永久静态域名（`*.ngrok-free.app`）重启永不换地址。
     - **Tailscale Funnel（免买域名永久 `ts.net`）**：一键开启 `https://<机器名>.<tailnet>.ts.net` 永久正规 HTTPS 公网直连，无拦截页、不限流量。
   - **本机 AI 一键接入**：自动检测 Claude Desktop、Cursor、Windsurf、Claude Code、Codex，一键写入配置。
