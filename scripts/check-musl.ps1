param([ValidateSet('check','build','test')][string]$Action='check',[switch]$Release)
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  $tools=Join-Path $root '.build-tools'
  $zig=Join-Path $tools 'ziglang\zig.exe'
  $sysroot=Join-Path $tools 'musl-root'
  if(!(Test-Path -LiteralPath $zig) -or !(Test-Path -LiteralPath "$sysroot\lib\rustlib\x86_64-unknown-linux-musl\lib")){throw 'Use a native Linux/musl toolchain or provision project-local Zig and the matching Rust musl standard library first.'}
  $env:CC_x86_64_unknown_linux_musl=Join-Path $PSScriptRoot 'zig-cc.cmd'
  $env:AR_x86_64_unknown_linux_musl=Join-Path $PSScriptRoot 'zig-ar.cmd'
  $env:ZIG_LOCAL_CACHE_DIR=Join-Path $tools 'zig-local'
  $env:ZIG_GLOBAL_CACHE_DIR=Join-Path $tools 'zig-global'
  $env:TMP=Join-Path $tools 'zig-tmp'
  $env:TEMP=$env:TMP
  $env:TMPDIR=$env:TMP
  $null=New-Item -ItemType Directory -Force -Path $env:TMP
  $env:CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_RUSTFLAGS="--sysroot=$sysroot -C linker=rust-lld -C target-feature=+crt-static"
  $opts=@('--target','x86_64-unknown-linux-musl','--locked','--message-format','short','-j','2')
  if($Release){ $opts+='--release' }
  if($Action -eq 'test'){ $opts+='--no-run' }
  cargo $Action @opts
  exit $LASTEXITCODE
}finally{Pop-Location}
