@echo off
set ELECTRON_RUN_AS_NODE=
cd /d "%~dp0"
start "" wscript.exe "%~dp0Start-PC-MCP.vbs"
