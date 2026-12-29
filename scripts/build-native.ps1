# Build and check the local Windows single-file artifact. No publish, no global cleanup.
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
Push-Location $root
try {
  & (Join-Path $PSScriptRoot 'prepare-native.ps1')
  cargo test --locked --target x86_64-pc-windows-msvc -- --test-threads=2
  if($LASTEXITCODE){throw 'Rust tests failed'}
  cargo build --locked --release --target x86_64-pc-windows-msvc
  if($LASTEXITCODE){throw 'Windows build failed'}
  $metadata=cargo metadata --no-deps --locked --format-version 1 | ConvertFrom-Json
  $exe=Join-Path $metadata.target_directory 'x86_64-pc-windows-msvc\release\pc-mcp.exe'
  $version=$metadata.packages[0].version
  if((Get-Item -LiteralPath $exe).VersionInfo.ProductVersion -ne $version){throw 'Version resource mismatch'}
  # A GUI-subsystem exe needs an explicit pipeline so pwsh waits for the
  # worker and supplies an inherited stdout handle even in a console host.
  $verified=& $exe --display-helper --verify-driver | Out-String
  if($LASTEXITCODE -or !$verified.Contains('Amyuni') -or !$verified.Contains('No installation.')){throw 'Amyuni driver verification failed'}
  $license=& $exe --display-helper --license | Out-String
  if($LASTEXITCODE -or !$license.Contains('Amyuni Technologies') -or
     !$license.Contains('By using this software, you accept to be prompted with an advertisement page which is not always under the control of the author.')){
    throw 'Missing Amyuni license or advertisement notice'
  }
  $tested=& $exe --capture --self-test | Out-String
  if($LASTEXITCODE -or $tested -notmatch 'self-test OK'){throw 'Synthetic capture check failed'}
  $dest=Join-Path $root "dist\PC-MCP-$version-x64.exe"
  $null=New-Item -ItemType Directory -Force -Path (Join-Path $root 'dist')
  Copy-Item -LiteralPath $exe -Destination $dest
  Get-FileHash -LiteralPath $dest
}finally{Pop-Location}
