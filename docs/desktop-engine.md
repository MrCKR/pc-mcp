# Windows 桌面引擎 · 0.2.2

桌面引擎与 MCP 主进程使用同一个 EXE。Windows 版含 15 个 MCP 工具，无需单独安装桌面服务或打开新的网络端口。

## 调用方式

1. 在同一条 stdio 连接中连续调用工具，或在 HTTP 初始化后复用 `Mcp-Session-Id`。客户端升级时刷新工具定义。
2. 对可访问控件，优先 `gui_action.ui_tree` → `invoke` 或 `set_value`。控件引用和截图引用互不替代。
3. 对需要看图操作的界面，调用 `screen_capture`。例如只取一个窗口并缩到 1280 像素宽：

```json
{"hwnd":123456,"max_width":1280,"format":"jpeg","quality":85}
```

4. 检查 `route`、`backend`、`warning`，确认目标和画面可信。若 `frame_input=true`，把最新返回的 `frame_id` 传给 `gui_action`，位置使用**返回图片原始像素网格**，不是聊天界面的预览尺寸，也不是桌面坐标。例：

```json
{"action":"click","frame_id":"替换为本次截图实际返回的32位ID","x":320,"y":180}
```

若源窗口位于 (100, 60)，源尺寸为 2560 × 1440，返回图为 1280 × 720，上例实际落点为 (740, 420)。多屏负坐标同样适用。使用 `frame_id` 时不再传 `hwnd`，也不再自行除以缩放比例。

5. 动作后重新观察。`frame_id` 只供鼠标操作，一次有效，最长 30 秒。`drag` 必须明确提供 `from_x`、`from_y`、`x`、`y`，四者均为图中坐标。键盘、UIA 操作、剪贴板不接受 `frame_id`。

## 多显示器

非窗口截图中的 `displays` 是各屏在 Windows 桌面中的物理坐标，不是缩放后图片坐标。`screens` 仍为总数。`index` 仅对应本次枚举，不是永久设备 ID，也不是 Windows 显示设置里的标号。按 `primary=true` 识别主屏。明确指定 `display_index`、`region` 或窗口时不会改截另一块屏。

2026-12-29 本机测试：水平双屏、均为 1920 × 1080、100% 缩放。`index=0` 左副屏原点 (-1920,0)，`index=1` 右主屏原点 (0,0)。整桌面源 3840 × 1080，默认返回 1920 × 540。若使用该图的 `frame_id`，图中 (480,270) 和 (1440,270) 分别映射到两屏中心 (-960,540) 和 (960,540)。

| 调用参数（只适用于上述布局） | 目标 |
|---|---|
| `{}` | 两屏拼接，整图宽度限制 1920 |
| `{"max_width":0}` | 两屏拼接，原始尺寸 |
| `{"display_index":0}` / `{"display_index":1}` | 左副屏 / 右主屏 |
| `{"region":{"x":-96,"y":508,"width":192,"height":64}}` | 主副屏交界，左右各 96 列 |

RC.17 在本机出现 DXGI 纯色帧且本地区域截图不再回退的问题。RC.18 忽略仅指针更新的 DXGI 帧，沿用原有超时；纯色区域也允许切换后端。实际复测通过 stdio 对临时标记执行左、右、跨屏原图及半尺寸 PNG/JPEG 共 5 次，均命中 DXGI，按格式容差检查 27,072 个采样点，未见错位。整屏与单屏只查询了真实选屏范围；整图 4,147,200 个像素的拼接及缩放使用合成色块。坐标转换通过 Rust 测试，不发送实际鼠标输入。未覆盖混合 DPI、上下排列或不同刷新率的同步性。

仅在获准的本地水平等高双屏环境中手动复测。以下命令使用 VS x64 开发者环境，会短暂显示一个不抢焦点的跨屏标记，检查标记范围，**不保存原图**：

```cmd
cl /nologo /EHsc /std:c++17 /MT /utf-8 /DUNICODE /D_UNICODE /DNOMINMAX /Fo:target\dual-marker.obj /Fe:target\dual-marker.exe test\dual-monitor-fixture.cpp user32.lib gdi32.lib dwmapi.lib wtsapi32.lib
python -I -B test/dual-monitor.py dist/PC-MCP-0.2.2-x64.exe target/dual-marker.exe --markers
```

## 兼容与安全边界

- 旧调用无需更改：不传 `frame_id` 的鼠标请求仍使用 Windows 桌面物理坐标。PNG 是默认格式；`quality` 只能与 `format=jpeg` 一起传。JPEG 默认 85，范围 1–100，`save_path` 不自动改扩展名。`encoded_bytes` 是编码后、Base64 前的字节数。剪贴板图片仍是 PNG。
- 声明了 `frame_id` 却不可用时直接拒绝，不回退到物理坐标。每个 MCP 会话只保留最近一次有效截图的变换和布局，整个进程最多 128 条，不保存历史图片。新截图请求会作废该会话的旧 ID；即将派发桌面输入或窗口修改时，其他会话的旧截图引用也会失效。失效或失败后重新观察，不重放。
- `repaint`、纯色或没有可确认布局的截图不提供坐标引用。指定窗口截图还绑定窗口句柄、PID 和截图矩形。原生层检查目标窗口位置及落点是否被遮挡，拖动检查两端。操作是系统级键鼠事件，并不是后台窗口消息。全屏或区域截图绑定显示布局，不能保证应用内容和画面中的按钮从未改变；校验与操作也不是原子事务。
- 当前会话锁定、断开、切换到安全桌面或布局改变时不会切换到其他会话取图。虚拟显示器的安装和恢复条件与 RC.16 相同，截图本身不建屏。仅 UIA 控件调用支持不移动指针；动作已派发不等于业务状态已改变。

## 生命周期与调用路径

```text
MCP → Rust 桌面调度 / 会话历史 / 坐标转换
      ├─ 私有匿名管道 → 同 EXE --desktop-worker（串行、按需启动）
      │                 ├─ 会话检查与目标解析
      │                 ├─ 截图 → 裁剪与缩放 → PNG 或 JPEG
      │                 └─ 窗口、UIA、键鼠、剪贴板
      └─ 一次性助手 → 应用启动（STA）、设备管理、真屏验证
```

工作进程复用图形设备、上下文和 UIA 客户端。每次截图重新获取帧；DXGI 重新获取输出复制对象，WGC 在每次请求后释放捕获会话和帧池，空闲时不录屏。不会把上一请求的图像或控件对象当作当前结果。工作进程在最后一次应答后空闲约 30 秒由主进程回收；管道损坏、超时或调用取消会丢弃当前进程，后续请求重新创建。截图可继续尝试同一目标的下一后端，输入不自动重发。

## 复测

在 Windows x64 的 VS 开发者命令行中，从工程根目录执行；需要 Python 和 Pillow。只对自建的离屏色块窗口做测试。`--stall` 让夹具主动阻塞首次绘制，`--idle` 等待真实的空闲回收。基线可省略。

```cmd
cl /nologo /EHsc /std:c++17 /MT /utf-8 /DUNICODE /D_UNICODE /Fo:target\fixture.obj /Fe:target\fixture.exe test\capture-fixture.cpp user32.lib gdi32.lib
python -I -B test/capture-route.py dist/PC-MCP-0.2.2-x64.exe target/fixture.exe
python -I -B test/desktop-engine.py dist/PC-MCP-0.2.2-x64.exe target/fixture.exe --idle --stall
```

基准使用私有 Windows Job Object 统计同一 stdio 服务启动的所有工作子进程，包括已经退出的短进程；每组 13 次，首次耗时单列，后续 12 次取中位数。不是多屏、4K、GPU 游戏或跨网络实测。

### 2026-12-29 最终候选包实测

| 同一台 Windows 10 22H2 电脑，96×64 离屏窗口 | RC.16 | RC.17 |
|---|---:|---:|
| 首次 PrintWindow PNG 截图 | 48.01 ms | 31.13 ms |
| 后续截图中位数 | 49.82 ms | 16.17 ms |
| 首次 UIA 查询（在截图测试之后） | 41.59 ms | 16.11 ms |
| 后续 UIA 查询中位数 | 41.47 ms | 8.20 ms |
| 上述 26 次请求启动的子进程总数 | 78 | 1 |

RC.17 的工作进程在 30.01 秒空闲后退出。另测工作子进程异常结束、主进程正常关闭、管道分片及超限请求，以及故意阻塞 PrintWindow 的情况：约 5.05 秒后结束该次等待及回退，下一次新窗口截图正常。验证了 JPEG 字节与保存文件一致、窗口边界变化和跨会话引用拒绝。没有向用户桌面注入鼠标或键盘事件，未用真实显卡输出做持续性能测试。
