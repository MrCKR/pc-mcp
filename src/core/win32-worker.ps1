$ErrorActionPreference = 'Stop'
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
try {
  [Console]::InputEncoding = $utf8NoBom
  [Console]::OutputEncoding = $utf8NoBom
} catch {}
$OutputEncoding = $utf8NoBom
$stdinReader = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8NoBom)
$stdoutWriter = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8NoBom)
$stdoutWriter.AutoFlush = $true

Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public class PcMcpWin32 {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder strText, int maxCount);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public KEYBDINPUT ki;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
    public uint pad1;
    public uint pad2;
  }

  [DllImport("user32.dll", SetLastError = true)]
  public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  public static void EnablePerMonitorDpi() {
    try {
      if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
    } catch {}
    try { SetProcessDPIAware(); } catch {}
  }

  public static bool IsWindowCloaked(IntPtr hWnd) {
    try {
      int cloaked = 0;
      if (DwmGetWindowAttribute(hWnd, 14, out cloaked, 4) == 0) {
        return cloaked != 0;
      }
    } catch {}
    return false;
  }

  public static void ForceForeground(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return;
    if (IsIconic(hWnd)) ShowWindow(hWnd, 9);
    IntPtr fg = GetForegroundWindow();
    uint fgPid = 0;
    uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    uint curThread = GetCurrentThreadId();
    if (fgThread != 0 && fgThread != curThread) {
      AttachThreadInput(curThread, fgThread, true);
      try {
        BringWindowToTop(hWnd);
        SetForegroundWindow(hWnd);
      } finally {
        AttachThreadInput(curThread, fgThread, false);
      }
    } else {
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    }
  }

  public static void SendUnicodeString(string text) {
    if (string.IsNullOrEmpty(text)) return;
    string normalized = text.Replace("\r\n", "\n").Replace("\r", "\n");
    var list = new List<INPUT>();
    foreach (char ch in normalized) {
      if (ch == '\n' || ch == '\t') {
        ushort vk = (ushort)(ch == '\n' ? 0x0D : 0x09);
        ushort scan = (ushort)MapVirtualKey(vk, 0);
        var kd = new INPUT(); kd.type = 1; kd.ki.wVk = vk; kd.ki.wScan = scan; kd.ki.dwFlags = 0;
        var ku = new INPUT(); ku.type = 1; ku.ki.wVk = vk; ku.ki.wScan = scan; ku.ki.dwFlags = 0x0002;
        list.Add(kd);
        list.Add(ku);
        continue;
      }
      var down = new INPUT();
      down.type = 1;
      down.ki.wVk = 0;
      down.ki.wScan = (ushort)ch;
      down.ki.dwFlags = 0x0004;
      list.Add(down);

      var up = new INPUT();
      up.type = 1;
      up.ki.wVk = 0;
      up.ki.wScan = (ushort)ch;
      up.ki.dwFlags = 0x0004 | 0x0002;
      list.Add(up);
    }
    var arr = list.ToArray();
    uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
    if (sent == 0 && arr.Length > 0) {
      throw new InvalidOperationException("SendInput blocked by Windows UIPI (target foreground window may be running as Administrator).");
    }
  }
}
"@

[PcMcpWin32]::EnablePerMonitorDpi()

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$VkMap = @{
  'CTRL' = 0x11; 'CONTROL' = 0x11; 'ALT' = 0x12; 'SHIFT' = 0x10;
  'WIN' = 0x5B; 'LWIN' = 0x5B; 'RWIN' = 0x5C; 'META' = 0x5B;
  'ENTER' = 0x0D; 'RETURN' = 0x0D; 'TAB' = 0x09; 'ESC' = 0x1B; 'ESCAPE' = 0x1B;
  'SPACE' = 0x20; 'BACKSPACE' = 0x08; 'BS' = 0x08; 'DELETE' = 0x2E; 'DEL' = 0x2E; 'INSERT' = 0x2D;
  'HOME' = 0x24; 'END' = 0x23; 'PAGEUP' = 0x21; 'PGUP' = 0x21; 'PAGEDOWN' = 0x22; 'PGDN' = 0x22;
  'UP' = 0x26; 'DOWN' = 0x28; 'LEFT' = 0x25; 'RIGHT' = 0x27;
  'F1' = 0x70; 'F2' = 0x71; 'F3' = 0x72; 'F4' = 0x73; 'F5' = 0x74; 'F6' = 0x75;
  'F7' = 0x76; 'F8' = 0x77; 'F9' = 0x78; 'F10' = 0x79; 'F11' = 0x7A; 'F12' = 0x7B;
  '/' = 0xBF; '?' = 0xBF; ',' = 0xBC; '.' = 0xBE; '-' = 0xBD; 'MINUS' = 0xBD;
  '=' = 0xBB; '+' = 0xBB; 'PLUS' = 0xBB; '[' = 0xDB; ']' = 0xDD; '\' = 0xDC;
  ';' = 0xBA; "'" = 0xDE; '`' = 0xC0; '~' = 0xC0
}
$ExtendedVks = @(0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5C)

function Split-HotkeyTokens([string]$keysStr) {
  $raw = $keysStr.Trim()
  if (-not $raw) { throw 'keys cannot be empty for hotkey.' }
  $tokens = New-Object System.Collections.Generic.List[string]
  $buf = ''
  for ($i = 0; $i -lt $raw.Length; $i++) {
    $ch = $raw[$i]
    if ($ch -eq '+') {
      if ($buf.Length -gt 0) {
        $tokens.Add($buf)
        $buf = ''
      } else {
        $tokens.Add('+')
      }
    } else {
      $buf += $ch
    }
  }
  if ($buf.Length -gt 0) { $tokens.Add($buf) }
  return ,$tokens.ToArray()
}

function Resolve-Vk([string]$token) {
  $u = $token.Trim().ToUpperInvariant()
  if ($VkMap.ContainsKey($u)) { return [byte]$VkMap[$u] }
  if ($u.Length -eq 1) {
    $c = [int][char]$u[0]
    if (($c -ge 48 -and $c -le 57) -or ($c -ge 65 -and $c -le 90)) { return [byte]$c }
  }
  if ($u -notmatch '^\d+$') {
    $k = [System.Windows.Forms.Keys]::None
    if ([Enum]::TryParse($token.Trim(), $true, [ref]$k) -and [Enum]::IsDefined([System.Windows.Forms.Keys], $k)) {
      return [byte](([int]$k) -band 0xFF)
    }
  }
  throw "Unsupported key token: $token"
}

function Get-VisibleWindows() {
  $fg = [PcMcpWin32]::GetForegroundWindow()
  $items = New-Object System.Collections.ArrayList
  $cb = [PcMcpWin32+EnumWindowsProc]{
    param([IntPtr]$hWnd, [IntPtr]$lParam)
    if (-not [PcMcpWin32]::IsWindowVisible($hWnd)) { return $true }
    if ([PcMcpWin32]::IsWindowCloaked($hWnd)) { return $true }
    $len = [PcMcpWin32]::GetWindowTextLength($hWnd)
    if ($len -le 0) { return $true }
    $sb = New-Object System.Text.StringBuilder ($len + 2)
    [PcMcpWin32]::GetWindowText($hWnd, $sb, $sb.Capacity) | Out-Null
    $title = $sb.ToString().Trim()
    if (-not $title) { return $true }
    $rect = New-Object PcMcpWin32+RECT
    [PcMcpWin32]::GetWindowRect($hWnd, [ref]$rect) | Out-Null
    $w = $rect.Right - $rect.Left
    $h = $rect.Bottom - $rect.Top
    $iconic = [PcMcpWin32]::IsIconic($hWnd)
    if (($w -le 0 -or $h -le 0) -and -not $iconic) { return $true }
    [uint32]$wPid = 0
    [PcMcpWin32]::GetWindowThreadProcessId($hWnd, [ref]$wPid) | Out-Null
    $procName = ''
    try { $procName = (Get-Process -Id $wPid -ErrorAction SilentlyContinue).ProcessName } catch {}
    [void]$items.Add([ordered]@{
      hwnd = [int64]$hWnd
      pid = [int]$wPid
      process_name = $procName
      title = $title
      is_foreground = ($hWnd -eq $fg)
      is_minimized = $iconic
      is_maximized = [PcMcpWin32]::IsZoomed($hWnd)
      bounds = [ordered]@{ x = $rect.Left; y = $rect.Top; width = $w; height = $h }
    })
    return $true
  }
  [PcMcpWin32]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
  return ,$items.ToArray()
}

function Find-TargetWindow($req) {
  if ($req.hwnd) { return [IntPtr][int64]$req.hwnd }
  if ($req.title) {
    $needle = [string]$req.title
    foreach ($w in (Get-VisibleWindows)) {
      if (
        ($w.title -and $w.title.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0) -or
        ($w.process_name -and $w.process_name.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0)
      ) {
        return [IntPtr][int64]$w.hwnd
      }
    }
    throw "No visible window matching: $needle"
  }
  $fg = [PcMcpWin32]::GetForegroundWindow()
  if ($fg -eq [IntPtr]::Zero) { throw 'No active foreground window.' }
  return $fg
}

while ($null -ne ($line = $stdinReader.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $reqId = ''
  try {
    $req = $line | ConvertFrom-Json
    $reqId = $req.id
    $cmd = [string]$req.cmd
    $res = $null

    switch ($cmd) {
      'ping' {
        $res = @{ ok = $true }
      }
      'windows_list' {
        $res = @{ windows = (Get-VisibleWindows) }
      }
      'window_control' {
        $hWnd = Find-TargetWindow $req
        $act = [string]$req.action
        switch ($act) {
          'focus'    { [PcMcpWin32]::ForceForeground($hWnd) }
          'minimize' { [PcMcpWin32]::ShowWindow($hWnd, 6) | Out-Null }
          'maximize' { [PcMcpWin32]::ShowWindow($hWnd, 3) | Out-Null }
          'restore'  { [PcMcpWin32]::ShowWindow($hWnd, 9) | Out-Null }
          'close'    { [PcMcpWin32]::PostMessage($hWnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null }
          default    { throw "Unknown window action: $act" }
        }
        $res = @{ hwnd = [int64]$hWnd; action = $act }
      }
      'screen_capture' {
        $bx = 0; $by = 0; $bw = 0; $bh = 0
        $targetHwnd = [IntPtr]::Zero
        if ($req.region) {
          $bx = [int]$req.region.x; $by = [int]$req.region.y
          $bw = [int]$req.region.width; $bh = [int]$req.region.height
        } elseif ($req.hwnd -or $req.title) {
          $targetHwnd = Find-TargetWindow $req
          if ([PcMcpWin32]::IsIconic($targetHwnd)) {
            [PcMcpWin32]::ShowWindow($targetHwnd, 9) | Out-Null
            Start-Sleep -Milliseconds 260
          }
          $r = New-Object PcMcpWin32+RECT
          [PcMcpWin32]::GetWindowRect($targetHwnd, [ref]$r) | Out-Null
          $bx = $r.Left; $by = $r.Top; $bw = $r.Right - $r.Left; $bh = $r.Bottom - $r.Top
          if ($bx -le -30000 -or $by -le -30000) {
            throw 'Target window is minimized and could not be restored.'
          }
        } elseif ($null -ne $req.display_index) {
          $screens = [System.Windows.Forms.Screen]::AllScreens
          $idx = [int]$req.display_index
          if ($idx -lt 0 -or $idx -ge $screens.Length) { throw "Display index $idx out of range (0..$($screens.Length - 1))" }
          $b = $screens[$idx].Bounds
          $bx = $b.X; $by = $b.Y; $bw = $b.Width; $bh = $b.Height
        } else {
          $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
          $bx = $vs.X; $by = $vs.Y; $bw = $vs.Width; $bh = $vs.Height
        }

        if ($bw -le 0 -or $bh -le 0) { throw "Invalid capture bounds (${bw}x${bh})" }

        $bmp = $null; $g = $null; $scaled = $null; $sg = $null; $ms = $null
        try {
          $bmp = New-Object System.Drawing.Bitmap($bw, $bh)
          $g = [System.Drawing.Graphics]::FromImage($bmp)
          $printed = $false
          if ($targetHwnd -ne [IntPtr]::Zero) {
            $hdc = $g.GetHdc()
            try {
              $printed = [PcMcpWin32]::PrintWindow($targetHwnd, $hdc, 2)
            } finally {
              $g.ReleaseHdc($hdc)
            }
          }
          if (-not $printed) {
            $g.CopyFromScreen($bx, $by, 0, 0, $bmp.Size)
          }
          $g.Dispose(); $g = $null

          $outBmp = $bmp
          $maxW = if ($null -ne $req.max_width) { [int]$req.max_width } else { 0 }
          if ($maxW -gt 0 -and $bmp.Width -gt $maxW) {
            $ratio = $maxW / [double]$bmp.Width
            $nh = [Math]::Max(1, [int][Math]::Round($bmp.Height * $ratio))
            $scaled = New-Object System.Drawing.Bitmap($maxW, $nh)
            $sg = [System.Drawing.Graphics]::FromImage($scaled)
            $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $sg.DrawImage($bmp, 0, 0, $maxW, $nh)
            $sg.Dispose(); $sg = $null
            $bmp.Dispose(); $bmp = $null
            $outBmp = $scaled
          }

          $ms = New-Object System.IO.MemoryStream
          $outBmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
          $finalW = $outBmp.Width
          $finalH = $outBmp.Height
          $bytes = $ms.ToArray()

          $res = @{
            origin_x = $bx
            origin_y = $by
            capture_width = $bw
            capture_height = $bh
            image_width = $finalW
            image_height = $finalH
            scale_x = [Math]::Round($bw / [double]$finalW, 4)
            scale_y = [Math]::Round($bh / [double]$finalH, 4)
            screens = [System.Windows.Forms.Screen]::AllScreens.Length
            base64 = [Convert]::ToBase64String($bytes)
          }
        } finally {
          if ($sg) { $sg.Dispose() }
          if ($g) { $g.Dispose() }
          if ($scaled) { $scaled.Dispose() }
          if ($bmp) { $bmp.Dispose() }
          if ($ms) { $ms.Dispose() }
        }
      }
      'ui_tree' {
        $hWnd = Find-TargetWindow $req
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($hWnd)
        if ($null -eq $root) { throw "Cannot inspect UIAutomation element for hwnd $([int64]$hWnd)" }
        $maxItems = if ($req.max_items) { [Math]::Min(500, [Math]::Max(1, [int]$req.max_items)) } else { 120 }
        $maxDepth = if ($req.max_depth) { [Math]::Min(12, [Math]::Max(1, [int]$req.max_depth)) } else { 6 }
        $elements = New-Object System.Collections.ArrayList
        $script:visitedNodes = 0
        $maxVisited = 1500
        $sw = [System.Diagnostics.Stopwatch]::StartNew()

        function Walk-Ui($el, [int]$depth) {
          if ($elements.Count -ge $maxItems -or $depth -gt $maxDepth -or $null -eq $el) { return }
          if ($script:visitedNodes -ge $maxVisited -or $sw.ElapsedMilliseconds -ge 8000) { return }
          $script:visitedNodes += 1
          try {
            $cur = $el.Current
            if (-not $cur.IsOffscreen) {
              $r = $cur.BoundingRectangle
              $ct = $cur.ControlType.ProgrammaticName -replace '^ControlType\.', ''
              $name = [string]$cur.Name
              $aid = [string]$cur.AutomationId
              if (($r.Width -gt 0 -and $r.Height -gt 0) -and ($name -or $aid -or $ct -in @('Button','Edit','Document','ComboBox','CheckBox','RadioButton','MenuItem','TabItem','Hyperlink','ListItem','TreeItem'))) {
                [void]$elements.Add([ordered]@{
                  type = $ct
                  name = if ($name.Length -gt 120) { $name.Substring(0, 120) } else { $name }
                  automation_id = $aid
                  depth = $depth
                  x = [int][Math]::Round($r.X)
                  y = [int][Math]::Round($r.Y)
                  width = [int][Math]::Round($r.Width)
                  height = [int][Math]::Round($r.Height)
                  center_x = [int][Math]::Round($r.X + $r.Width / 2)
                  center_y = [int][Math]::Round($r.Y + $r.Height / 2)
                })
              }
            }
          } catch {}
          if ($elements.Count -ge $maxItems -or $depth -ge $maxDepth -or $script:visitedNodes -ge $maxVisited -or $sw.ElapsedMilliseconds -ge 8000) { return }
          try {
            $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
            $child = $walker.GetFirstChild($el)
            while ($null -ne $child -and $elements.Count -lt $maxItems -and $script:visitedNodes -lt $maxVisited -and $sw.ElapsedMilliseconds -lt 8000) {
              Walk-Ui $child ($depth + 1)
              $child = $walker.GetNextSibling($child)
            }
          } catch {}
        }

        Walk-Ui $root 0
        $sw.Stop()
        $res = @{
          hwnd = [int64]$hWnd
          window_title = $root.Current.Name
          count = $elements.Count
          visited_nodes = $script:visitedNodes
          elements = ,$elements.ToArray()
        }
      }
      'mouse' {
        $act = [string]$req.action
        if ($null -ne $req.x -and $null -ne $req.y -and $act -ne 'drag') {
          [PcMcpWin32]::SetCursorPos([int]$req.x, [int]$req.y) | Out-Null
          Start-Sleep -Milliseconds 15
        }
        switch ($act) {
          'move' { }
          'click' {
            [PcMcpWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 20
            [PcMcpWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
          }
          'double_click' {
            for ($i = 0; $i -lt 2; $i++) {
              [PcMcpWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
              Start-Sleep -Milliseconds 15
              [PcMcpWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
              Start-Sleep -Milliseconds 35
            }
          }
          'right_click' {
            [PcMcpWin32]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 20
            [PcMcpWin32]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero)
          }
          'middle_click' {
            [PcMcpWin32]::mouse_event(0x0020, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 20
            [PcMcpWin32]::mouse_event(0x0040, 0, 0, 0, [UIntPtr]::Zero)
          }
          'drag' {
            if ($null -eq $req.x -or $null -eq $req.y) { throw 'x and y destination coordinates are required for drag.' }
            $curPt = New-Object PcMcpWin32+POINT
            [PcMcpWin32]::GetCursorPos([ref]$curPt) | Out-Null
            $fx = if ($null -ne $req.from_x) { [int]$req.from_x } else { $curPt.X }
            $fy = if ($null -ne $req.from_y) { [int]$req.from_y } else { $curPt.Y }
            $tx = [int]$req.x
            $ty = [int]$req.y
            [PcMcpWin32]::SetCursorPos($fx, $fy) | Out-Null
            Start-Sleep -Milliseconds 30
            [PcMcpWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
            try {
              Start-Sleep -Milliseconds 40
              $steps = 10
              for ($s = 1; $s -le $steps; $s++) {
                $ix = [int][Math]::Round($fx + ($tx - $fx) * ($s / [double]$steps))
                $iy = [int][Math]::Round($fy + ($ty - $fy) * ($s / [double]$steps))
                [PcMcpWin32]::SetCursorPos($ix, $iy) | Out-Null
                Start-Sleep -Milliseconds 12
              }
            } finally {
              [PcMcpWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
            }
          }
          'scroll' {
            $delta = if ($null -ne $req.delta) { [int]$req.delta } else { -360 }
            [PcMcpWin32]::mouse_event(0x0800, 0, 0, $delta, [UIntPtr]::Zero)
          }
          default { throw "Unknown mouse action: $act" }
        }
        $pt = New-Object PcMcpWin32+POINT
        [PcMcpWin32]::GetCursorPos([ref]$pt) | Out-Null
        $res = @{ action = $act; cursor_x = $pt.X; cursor_y = $pt.Y }
      }
      'keyboard' {
        $act = [string]$req.action
        if ($act -eq 'type') {
          [PcMcpWin32]::SendUnicodeString([string]$req.text)
          $res = @{ action = 'type'; length = ([string]$req.text).Length }
        } elseif ($act -eq 'hotkey') {
          $parts = Split-HotkeyTokens ([string]$req.keys)
          $vks = @()
          foreach ($p in $parts) { $vks += (Resolve-Vk $p) }
          $pressed = New-Object System.Collections.Generic.List[byte]
          try {
            foreach ($vk in $vks) {
              $scan = [byte]([PcMcpWin32]::MapVirtualKey([uint32]$vk, 0) -band 0xFF)
              $flags = if ($ExtendedVks -contains [int]$vk) { [uint32]0x0001 } else { [uint32]0 }
              [PcMcpWin32]::keybd_event($vk, $scan, $flags, [UIntPtr]::Zero)
              $pressed.Add($vk)
              Start-Sleep -Milliseconds 12
            }
          } finally {
            for ($i = $pressed.Count - 1; $i -ge 0; $i--) {
              $vkUp = $pressed[$i]
              $scanUp = [byte]([PcMcpWin32]::MapVirtualKey([uint32]$vkUp, 0) -band 0xFF)
              $flagsUp = if ($ExtendedVks -contains [int]$vkUp) { [uint32](0x0001 -bor 0x0002) } else { [uint32]0x0002 }
              [PcMcpWin32]::keybd_event($vkUp, $scanUp, $flagsUp, [UIntPtr]::Zero)
              Start-Sleep -Milliseconds 10
            }
          }
          $res = @{ action = 'hotkey'; keys = [string]$req.keys }
        } else {
          throw "Unknown keyboard action: $act"
        }
      }
      'clipboard' {
        $act = [string]$req.action
        if ($act -eq 'get_text') {
          $txt = if ([System.Windows.Forms.Clipboard]::ContainsText()) { [System.Windows.Forms.Clipboard]::GetText() } else { '' }
          $res = @{ text = $txt }
        } elseif ($act -eq 'set_text') {
          $t = [string]$req.text
          if ($t.Length -eq 0) { [System.Windows.Forms.Clipboard]::Clear() }
          else { [System.Windows.Forms.Clipboard]::SetText($t) }
          $res = @{ ok = $true; length = $t.Length }
        } elseif ($act -eq 'get_image') {
          if (-not [System.Windows.Forms.Clipboard]::ContainsImage()) {
            $res = @{ has_image = $false }
          } else {
            $img = $null; $ms = $null
            try {
              $img = [System.Windows.Forms.Clipboard]::GetImage()
              $ms = New-Object System.IO.MemoryStream
              $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
              $w = $img.Width; $h = $img.Height
              $b64 = [Convert]::ToBase64String($ms.ToArray())
              $res = @{ has_image = $true; width = $w; height = $h; base64 = $b64 }
            } finally {
              if ($img) { $img.Dispose() }
              if ($ms) { $ms.Dispose() }
            }
          }
        } else {
          throw "Unknown clipboard action: $act"
        }
      }
      default {
        throw "Unknown worker command: $cmd"
      }
    }

    $out = @{ id = $reqId; ok = $true; result = $res } | ConvertTo-Json -Compress -Depth 8
    $stdoutWriter.WriteLine($out)
  } catch {
    $errOut = @{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
    $stdoutWriter.WriteLine($errOut)
  }
}
