Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
On Error Resume Next
shell.Environment("PROCESS").Remove("ELECTRON_RUN_AS_NODE")
On Error GoTo 0
root = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = root & "\node_modules\electron\dist\electron.exe"
If fso.FileExists(electronExe) Then
  shell.CurrentDirectory = root
  shell.Run """" & electronExe & """ .", 0, False
Else
  MsgBox "请先在目录中运行 pnpm install 安装依赖。", 48, "PC-MCP"
End If
