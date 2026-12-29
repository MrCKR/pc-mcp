@echo off
setlocal
set args=
:next
if "%~1"=="" goto compile
if not "%~1"=="--target" if not "%~1"=="x86_64-unknown-linux-musl" if not "%~1"=="--target=x86_64-unknown-linux-musl" set args=%args% "%~1"
shift /1
goto next
:compile
"%~dp0..\.build-tools\ziglang\zig.exe" cc -target x86_64-linux-musl %args%
