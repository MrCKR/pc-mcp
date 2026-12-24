Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
On Error Resume Next
shell.Environment("PROCESS").Remove("ELECTRON_RUN_AS_NODE")
On Error GoTo 0
root = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = root & "\node_modules\electron\dist\electron.exe"
extraArgs = ""
For i = 0 To WScript.Arguments.Count - 1
  extraArgs = extraArgs & " """ & WScript.Arguments(i) & """"
Next
If fso.FileExists(electronExe) Then
  shell.CurrentDirectory = root
  shell.Run """" & electronExe & """ ." & extraArgs, 0, False
Else
  MsgBox "请先在目录中运行 pnpm install 安装依赖。", 48, "PC-MCP"
End If
