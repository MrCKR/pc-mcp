# AI 工作区 ↔ 远端电脑 · 0.2.2

**只升级远端。** 本机不安装 PC-MCP，不监听端口，不需要公网地址。远端托盘或 `--serve` 复用原 MCP 服务端口。AI 客户端需要能读写当前工作区、运行本机 HTTP 请求并访问远端地址。仅有聊天和远程工具、没有本地文件权限的客户端不能直接取本机文件。目录传输请先打包为单个文件。

## 怎么用

升级远端并重新连接，确认工具列表包含 `fs_transfer`。例如“把工作区 Build/Game.zip 传到安卓机 E:\Build\Game.zip，目标存在就停止”或“把远端 /tmp/report.zip 下载到当前项目 downloads 目录”。AI 应先确认两端路径及覆盖权限。`fs_download` 仍表示**让远端自己从 URL 下载**，不等于传回本机。

1. 上传：本机先计算文件大小及 SHA-256。用 `fs_transfer` 申请任务，`path` 是远端目标。下例是空文件，实际传输请使用真实大小和摘要。

   ```json
   {"action":"upload","path":"E:\\Build\\empty.bin","size":0,"sha256":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}
   ```

   默认 `expected_sha256="missing"`。仅在用户明确允许替换时，额外提供**已有远端文件**的 `expected_sha256`，与上传源文件的 `sha256` 不同。传输完成前新文件不出现在目标路径，旧文件不被提前覆盖。版本不符返回 `FILE_CONFLICT`，不要自动改成强制覆盖。

2. 下载：申请 `{"action":"download","path":"/tmp/report.zip"}`，远端打开普通文件，流式计算完整 SHA-256 后返回任务。大文件在创建和完成时都要做本地磁盘校验，调用方应留足超时时间。

3. 使用本机 HTTP 能力按下面协议传输。可选参考脚本 [Python 标准库](../scripts/transfer.py) 或 [PowerShell](../scripts/transfer.ps1)，**二选一，不是必须安装的组件**。脚本在本机执行，不是通过远端 `shell_exec` 执行。先确认返回 URL 的协议、主机、端口与获准的 MCP 入口相符。参数 `--origin` 只填可信源，不带 `/mcp`、代理路径、密钥或查询串。禁止自动跟随重定向。

   ```powershell
   # 示例变量 $task 是工具返回的 content[0].text 原始单行 JSON，不是整条 JSON-RPC 响应。
   # 由本地调用器从内存送入 stdin，不把凭证粘进命令、聊天或日志。
   python -I -B scripts/transfer.py inspect ./Build/Game.zip
   $task | python -I -B scripts/transfer.py upload ./Build/Game.zip --origin https://example.org
   # 下载需要另一份 download 任务。目标父目录须已存在。
   $downloadTask | python -I -B scripts/transfer.py download ./downloads/report.zip --origin https://example.org
   ```

   ```powershell
   # 已有 PowerShell 7 且允许执行脚本的环境，无需 Python。
   pwsh -NoProfile -File scripts/transfer.ps1 inspect ./Build/Game.zip
   $task | pwsh -NoProfile -File scripts/transfer.ps1 upload ./Build/Game.zip -Origin https://example.org
   $downloadTask | pwsh -NoProfile -File scripts/transfer.ps1 download ./downloads/report.zip -Origin https://example.org
   ```

   若客户端无法把工具结果安全送入本地命令，请使用它的保密输入机制或受信任的本地协调程序，不要打印票据。脚本不会绕过系统执行策略。无需将文件转为 Base64 或让模型转述文件内容。Python 版要求 3.11+，下载使用同目录硬链接无覆盖发布，需要文件系统支持。PowerShell 示例上传可续传，下载每次重新读取，失败可能保留随机命名的 `.part` 文件。

4. 同一 MCP 会话可用 `{"action":"list"}`、`{"action":"status","transfer_id":"…"}`、`cancel` 或 `resume`。后二者也传 `transfer_id`。`resume` 重新发放票据并立即废止旧票。Python 示例上传按服务端偏移继续，下载由本地 `.pc-mcp-<id>.part` 实际长度继续，下载前缀只在整文件摘要验证通过后才可使用。`progress=100` 只代表字节已传输，完成以 `status=completed` 和 `sha256_verified=true` 为准。下载方必须独立验证本地文件。

## 传输协议 `pc-mcp-transfer/1`

控制请求沿用已认证 HTTP/SSE，HTTP 必须保留初始化时的 `Mcp-Session-Id`。单独的 `--stdio`、无会话 HTTP 不创建传输任务。票据仅由 `upload`、`download`、`resume` 返回；`list` 和 `status` 不返回临时凭证。`token` 是单任务的短期访问权限，放在 `Authorization: Bearer <token>`，不是 MCP 长期密码。它可能出现在 MCP 客户端的工具结果中，应按敏感数据保护。不要放进 URL、日志或命令行。只有任务控制绑定会话，持有临时票据的一方可以进行本任务对应的 HTTP 操作。

| 请求 | 用法 |
|---|---|
| `HEAD {url}` | 读取 `Upload-Offset`、`X-File-Size`、`X-Chunk-Size`。下载偏移代表服务端已提供的连续范围，不能证明本地已落盘。 |
| `PUT {url}` | `Content-Type: application/octet-stream`，精确 `Content-Length`，`Upload-Offset` 从 0 开始，`X-Chunk-SHA256` 为本块十六进制摘要。每次 1 到 4,194,304 字节，顺序写。200 JSON `offset` 为下一位置。仅最近一块完全相同的重送可幂等确认。 |
| `GET {url}` | 单段 `Range: bytes=start-end`，含末尾，最多 4 MiB，不跳过尚未请求的范围。206 后检查 `Content-Range`、`Content-Length` 和 `X-Chunk-SHA256`。可重新拉取之前的范围。 |
| `POST {url}/finish` | 两个方向均需执行。正文 `application/json`，带长度，`{"sha256":"完整文件的64位十六进制摘要"}`。空文件不用分块。上传校验实际临时文件后再提交，下载验证源未变更。若应答丢失，先查 MCP `status`，不要盲目重复提交。 |

数据路径为同入口 `/transfer/{id}`，反代有前缀时保留此前缀并由代理剥离后转发。自定义代理应同时转发 MCP 及传输路径，保留 `Authorization`、`Range` 和自定义头，支持 HEAD/GET/PUT/POST，不缓存、不改写或压缩正文。服务端不接受数据端点的查询串或浏览器 Origin。使用可信局域网或 HTTPS；普通 HTTP 不加密，外部隧道提供方可有额外限制。公网和第三方隧道尚需单独验证。

临时凭证在 10 分钟无有效数据块后失效；进程内未完成任务在闲置 30 分钟内可由原会话 `resume`。完成、取消、删除会话、暂停、换密钥、相关入口配置变化或进程退出会使票据失效。重新启动服务后不可继续原任务。最多 16 个未完成任务，2 个并行传输或校验操作。`verifying` 表示正在校验，进入 `committing` 后不接受取消。终态保留约 10 分钟，最多保存 128 条活动及历史任务。上传生命周期中断时正常退出会尝试清理本任务的临时文件；强制断电或进程崩溃可能留有临时文件。

## 隔离回归

`python -I -B test/transfer-smoke.py <可执行文件> --large` 在临时配置、随机回环端口下测试含中文路径的 65 MiB + 17 字节原始二进制、断点续传、摘要错误、冲突、代理前缀、SSE 和取消。另运行 `python -I -B test/transfer-client.py` 测试本地示例。所有测试只使用合成文件，不访问真实打包机。
