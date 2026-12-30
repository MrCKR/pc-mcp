# Windows PowerShell 5.1+ or PowerShell 7. Ticket: one JSON line on stdin.
# No installation, profile changes, listener, saved secrets or third-party modules.
param(
    [Parameter(Mandatory,Position=0)][ValidateSet('inspect','upload','download')][string]$Action,
    [Parameter(Mandatory,Position=1)][string]$Path,
    [string]$Origin
)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Set-StrictMode -Version Latest
$cap=4194304
$client=$null
$file=$null
$hasher=$null
$reason='Local file or HTTP operation failed.'
function Reject([string]$message){$script:reason=$message;throw 'transfer rejected'}
function Digest([byte[]]$bytes){[BitConverter]::ToString($script:hasher.ComputeHash($bytes)).Replace('-','').ToLowerInvariant()}
function FileDigest([IO.FileStream]$stream){
    $stream.Position=0
    [BitConverter]::ToString($script:hasher.ComputeHash($stream)).Replace('-','').ToLowerInvariant()
}
function Request([string]$method,[long]$start=0,[int]$count=0,[byte[]]$bytes=$null){
    $finish=$method -eq 'POST'
    $uri=$script:targetUrl
    if($finish){$uri=[Uri]::new($uri.AbsoluteUri+'/finish')}
    $req=[Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::new($method),$uri)
    $res=$null
    try{
        $req.Headers.Authorization=[Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer',$script:ticket.token)
        if($method -eq 'GET'){
            $req.Headers.Range=[Net.Http.Headers.RangeHeaderValue]::new($start,($start+$count-1))
        }elseif($method -eq 'PUT'){
            $req.Headers.Add('Upload-Offset',[string]$start)
            $req.Headers.Add('X-Chunk-SHA256',(Digest $bytes))
            $req.Content=[Net.Http.ByteArrayContent]::new($bytes)
            $req.Content.Headers.ContentType=[Net.Http.Headers.MediaTypeHeaderValue]::new('application/octet-stream')
        }elseif($finish){
            $json=@{sha256=$script:ticket.sha256}|ConvertTo-Json -Compress
            $req.Content=[Net.Http.StringContent]::new($json,[Text.Encoding]::UTF8,'application/json')
        }
        $res=$script:client.SendAsync($req).GetAwaiter().GetResult()
        $expected=if($method -eq 'GET'){206}else{200}
        if([int]$res.StatusCode -ne $expected){Reject ("HTTP {0} on {1}; check fs_transfer status." -f [int]$res.StatusCode,$method)}
        if($method -eq 'HEAD'){
            $position=[long](@($res.Headers.GetValues('Upload-Offset'))[0])
            if([long](@($res.Headers.GetValues('X-File-Size'))[0]) -ne $script:size -or $position -lt 0 -or $position -gt $script:size){Reject 'Unexpected remote size or offset.'}
            return $position
        }
        if($method -eq 'GET'){
            $block=$res.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
            $range='bytes {0}-{1}/{2}' -f $start,($start+$count-1),$script:size
            if($block.Length -ne $count -or $res.Content.Headers.ContentRange.ToString() -cne $range -or
               (Digest $block) -cne @($res.Headers.GetValues('X-Chunk-SHA256'))[0]){Reject 'Invalid download range, length or hash.'}
            return ,$block
        }
        $value=$res.Content.ReadAsStringAsync().GetAwaiter().GetResult()|ConvertFrom-Json
        if($finish){
            if($value.status -cne 'completed' -or $value.sha256_verified -ne $true -or $value.sha256 -cne $script:ticket.sha256){Reject 'Finish not confirmed. Check MCP status.'}
        }elseif($value.offset -ne ($start+$count)){Reject 'Unexpected server offset.'}
    }finally{
        if($null -ne $res){$res.Dispose()};$req.Dispose()
    }
}
try{
    $Action=$Action.ToLowerInvariant()
    $full=$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
    $hasher=[Security.Cryptography.SHA256]::Create()
    if($Action -ne 'download'){
        $file=[IO.File]::Open($full,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        $sha=FileDigest $file
        if($Action -eq 'inspect'){
            [ordered]@{action='upload';size=$file.Length;sha256=$sha}|ConvertTo-Json -Compress
            return
        }
    }
    if(!$Origin -or $Origin -match '[?#@\\\s]'){Reject 'Specify a trusted -Origin without credentials, query or path.'}
    $trusted=[Uri]::new($Origin,[UriKind]::Absolute)
    if($trusted.AbsolutePath -ne '/' -or $trusted.Scheme -notin 'http','https'){Reject 'Invalid origin.'}
    if($trusted.Scheme -eq 'http' -and !$trusted.IsLoopback -and
       ($trusted.HostNameType -ne [UriHostNameType]::IPv4 -or $trusted.Host -notmatch '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)')){Reject 'Public endpoints require HTTPS.'}
    $line=[Console]::ReadLine()
    if(!$line -or $line.Length -gt 65536){Reject 'Supply one transfer ticket JSON line using stdin.'}
    $ticket=$line|ConvertFrom-Json
    if($ticket.transfer_id -cnotmatch '^[0-9a-f]{32}$' -or $ticket.action -cne $Action -or
       $ticket.token -cnotmatch '^tf_[0-9a-f]{64}$' -or $ticket.sha256 -cnotmatch '^[0-9a-f]{64}$' -or
       $ticket.chunk_size -ne $cap -or $ticket.status -notin 'waiting','transferring' -or $ticket.url -match '[?#@\\\s]'){Reject 'Invalid ticket or direction.'}
    $targetUrl=[Uri]::new($ticket.url,[UriKind]::Absolute)
    if($targetUrl.GetLeftPart([UriPartial]::Authority) -ine $trusted.GetLeftPart([UriPartial]::Authority) -or
       !$targetUrl.AbsolutePath.EndsWith('/transfer/'+$ticket.transfer_id,[StringComparison]::Ordinal)){Reject 'Ticket origin or path mismatch.'}
    $size=[long]$ticket.size
    if($size -lt 0){Reject 'Invalid size.'}
    if($Action -eq 'upload' -and ($file.Length -ne $size -or $sha -cne $ticket.sha256)){Reject 'Local upload size or hash changed.'}
    Add-Type -AssemblyName System.Net.Http
    $handler=[Net.Http.HttpClientHandler]::new();$handler.AllowAutoRedirect=$false;$handler.UseProxy=$false;$handler.UseCookies=$false
    $client=[Net.Http.HttpClient]::new($handler);$client.Timeout=[TimeSpan]::FromSeconds(90);$client.MaxResponseContentBufferSize=$cap
    $offset=Request HEAD
    if($Action -eq 'download'){
        if(Test-Path -LiteralPath $full){Reject 'Destination already exists.'}
        $part=Join-Path ([IO.Path]::GetDirectoryName($full)) ('.pc-mcp-'+$ticket.transfer_id+'.part')
        if($part -eq $full){Reject 'Destination conflicts with staging path.'}
        # This example creates a fresh part for each attempt. Restarting a
        # download may re-read earlier ranges; never open an untrusted part.
        $part=$part+'.'+[guid]::NewGuid().ToString('N')
        $file=[IO.File]::Open($part,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
        $offset=0L
    }
    $file.Position=$offset
    while($offset -lt $size){
        $count=[int][Math]::Min([long]$cap,($size-$offset))
        if($Action -eq 'upload'){
            $buf=[byte[]]::new($count);$used=0
            while($used -lt $count){$read=$file.Read($buf,$used,$count-$used);if(!$read){Reject 'Source truncated.'};$used+=$read}
            Request PUT $offset $count $buf
        }else{
            $buf=Request GET $offset $count
            $file.Write($buf,0,$count)
        }
        $offset+=$count
        [Console]::Error.WriteLine(('{0} {1}/{2}' -f $Action,$offset,$size))
    }
    if($Action -eq 'download'){
        $file.Flush($true)
        if($file.Length -ne $size -or (FileDigest $file) -cne $ticket.sha256){Reject 'Local download failed SHA-256 verification.'}
        $file.Dispose();$file=$null
        [IO.File]::Move($part,$full)
    }
    $reason='Finish result unknown. Check fs_transfer status; do not automatically repeat.'
    Request POST
    [ordered]@{status='completed';action=$Action;size=$size;sha256=$ticket.sha256;transfer_id=$ticket.transfer_id}|ConvertTo-Json -Compress
}catch{
    [Console]::Error.WriteLine($reason)
    exit 2
}finally{
    if($null -ne $client){$client.Dispose()}
    if($null -ne $file){$file.Dispose()}
    if($null -ne $hasher){$hasher.Dispose()}
}
