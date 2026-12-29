# Windows build step only. Pinned sources, no driver installation or privileged actions.
$ErrorActionPreference='Stop'
$vendor=Join-Path (Split-Path -Parent $PSScriptRoot) 'native\vendor'
$amyuni=Join-Path $vendor 'amyuni'
foreach($dir in 'nlohmann','amyuni\x64'){ $null=New-Item -ItemType Directory -Force -Path (Join-Path $vendor $dir) }

function Get-VerifiedStream([string]$Uri,[string]$Expected){
  $ProgressPreference='SilentlyContinue'
  $stream=(Invoke-WebRequest -UseBasicParsing -Uri $Uri -TimeoutSec 90).RawContentStream
  $stream.Position=0
  if((Get-FileHash -InputStream $stream -Algorithm SHA256).Hash -ne $Expected){
    $stream.Dispose()
    throw "Integrity check failed: $Uri"
  }
  $stream.Position=0
  return ,$stream
}
function Test-Hash([string]$Path,[string]$Expected){
  return (Test-Path -LiteralPath $Path -PathType Leaf) -and (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -eq $Expected
}
$header=Join-Path $vendor 'nlohmann\json.hpp'
$headerHash='AAF127C04CB31C406E5B04A63F1AE89369FCCDE6D8FA7CDDA1ED4F32DFC5DE63'
if(!(Test-Hash $header $headerHash)){
  $stream=Get-VerifiedStream 'https://raw.githubusercontent.com/nlohmann/json/v3.12.0/single_include/nlohmann/json.hpp' $headerHash
  try{[IO.File]::WriteAllBytes($header,$stream.ToArray())}finally{$stream.Dispose()}
  if(!(Test-Hash $header $headerHash)){throw 'Integrity check failed: json.hpp'}
}

# Only these original members are needed. The INF requires the x64 subdirectory.
$expected=@{
  'usbmmIdd.inf'='A8750CA15A86742F3012886C9932BB974158CD2D9779CF891C730D976A47726A'
  'usbmmidd.cat'='470149C4CF9970BA59070AA7C9409C9F63A15727DE99BAB53E7E51F55310779F'
  'x64/usbmmIdd.dll'='DC135D675127113915A7E5AA9FE57C84EDAD6BE41D0890B265EF124AB26EA9E3'
  'License.txt'='44C73FC4110979899DBB5054662DE581F7D4350939F19BB2D50574F613314BA2'
}
$archive=$null
try{
  foreach($name in $expected.Keys){
    $path=Join-Path $amyuni $name
    if(Test-Hash $path $expected[$name]){continue}
    if(!$archive){
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      $zip=Get-VerifiedStream 'https://www.amyuni.com/downloads/usbmmidd_v2.zip' '629b51e9944762bae73948171c65d09a79595cf4c771a82ebc003fbba5b24f51'
      $archive=[IO.Compression.ZipArchive]::new($zip,[IO.Compression.ZipArchiveMode]::Read)
    }
    $entry=$archive.GetEntry("usbmmidd_v2/$name")
    if(!$entry){throw "Missing Amyuni member: $name"}
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,$path,$true)
    if(!(Test-Hash $path $expected[$name])){throw "Integrity check failed: $name"}
  }
}finally{if($archive){$archive.Dispose()}}

$cat=Join-Path $amyuni 'usbmmidd.cat'
$dll=Join-Path $amyuni 'x64\usbmmIdd.dll'
foreach($path in $cat,$dll){
  if((Get-AuthenticodeSignature -LiteralPath $path).Status -ne 'Valid'){throw "Untrusted signature: $path"}
}
$kits=(Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots').KitsRoot10
$signTool=Get-ChildItem -Path (Join-Path $kits 'bin\10.*\x64\signtool.exe') -File |
  Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1 -ExpandProperty FullName
if(!$signTool){throw 'Windows SDK x64 SignTool is required'}
foreach($member in (Join-Path $amyuni 'usbmmIdd.inf'),$dll){
  $null=& $signTool verify /kp /c $cat $member
  if($LASTEXITCODE){throw "Amyuni catalog verification failed: $member"}
}
Write-Output 'Verified nlohmann/json 3.12.0 and signed Amyuni USBMMIDD v2 x64. No installation.'
