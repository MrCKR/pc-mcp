# Windows 屏保状态

`pc_info` 的 `summary` 在 Windows 上增加 `screensaverActive` 字段：`true` 表示系统当前报告屏保正在运行，`false` 表示没有运行，无法读取时为 `null`。Linux 返回 `null`。

新增 `screensaver_dismiss` 工具，不需要参数。它读取屏保状态；没有屏保时返回 `already_clear`，有屏保时发送一次最小鼠标唤醒动作并重新读取状态，返回 `dismissed` 或 `still_active`。

它不读取、输入或判断 Windows 密码，也不绕过锁屏或安全桌面。Windows 自身拒绝安全桌面操作时，工具返回错误；这不是虚拟显示器故障。是否调用该工具由连接客户端的 Agent 和用户提示词决定，PC-MCP 只提供状态和动作。
