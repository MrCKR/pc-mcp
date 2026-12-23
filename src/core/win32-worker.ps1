$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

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

  public static void ForceForeground(IntPtr hWnd) {
    if (IsIconic(hWnd)) ShowWindow(hWnd, 9);
    IntPtr fg = GetForegroundWindow();
    uint fgPid;
    uint fgThread = GetWindowThreadProcessId(fg, out fgPid);
    uint curThread = GetCurrentThreadId();
    if (fgThread != curThread) {
      AttachThreadInput(curThread, fgThread, true);
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
      AttachThreadInput(curThread, fgThread, false);
    } else {
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    }
  }

  public static void SendUnicodeString(string text) {
    if (string.IsNullOrEmpty(text)) return;
    var list = new List<INPUT>();
    foreach (char ch in text) {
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
    SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
  }
}
"@

[PcMcpWin32]::SetProcessDPIAware() | Out-Null

$VkMap = @{
  'CTRL' = 0x11; 'CONTROL' = 0x11; 'ALT' = 0x12; 'SHIFT' = 0x10;
  'WIN' = 0x5B; 'LWIN' = 0x5B; 'META' = 0x5B;
  'ENTER' = 0x0D; 'RETURN' = 0x0D; 'TAB' = 0x09; 'ESC' = 0x1B; 'ESCAPE' = 0x1B;
  'SPACE' = 0x20; 'BACKSPACE' = 0x08; 'BS' = 0x08; 'DELETE' = 0x2E; 'DEL' = 0x2E; 'INSERT' = 0x2D;
  'HOME' = 0x24; 'END' = 0x23; 'PAGEUP' = 0x21; 'PGUP' = 0x21; 'PAGEDOWN' = 0x22; 'PGDN' = 0x22;
  'UP' = 0x26; 'DOWN' = 0x28; 'LEFT' = 0x25; 'RIGHT' = 0x27;
  'F1' = 0x70; 'F2' = 0x71; 'F3' = 0x72; 'F4' = 0x73; 'F5' = 0x74; 'F6' = 0x75;
  'F7' = 0x76; 'F8' = 0x77; 'F9' = 0x78; 'F10' = 0x79; 'F11' = 0x7A; 'F12' = 0x7B
}

function Resolve-Vk([string]$token) {
  $u = $token.Trim().ToUpperInvariant()
  if ($VkMap.ContainsKey($u)) { return [byte]$VkMap[$u] }
  if ($u.Length -eq 1) {
    $c = [int][char]$u[0]
    if (($c -ge 48 -and $c -le 57) -or ($c -ge 65 -and $c -le 90)) { return [byte]$c }
  }
  $k = [System.Windows.Forms.Keys]::None
  if ([Enum]::TryParse($token.Trim(), $true, [ref]$k)) {
    return [byte](([int]$k) -band 0xFF)
  }
  throw "Unsupported key token: $token"
}

function Get-VisibleWindows() {
  $fg = [PcMcpWin32]::GetForegroundWindow()
  $items = New-Object System.Collections.ArrayList
  $cb = [PcMcpWin32+EnumWindowsProc]{
    param([IntPtr]$hWnd, [IntPtr]$lParam)
    if (-not [PcMcpWin32]::IsWindowVisible($hWnd)) { return $true }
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
    if ($w -le 0 -and $h -le 0 -and -not [PcMcpWin32]::IsIconic($hWnd)) { return $true }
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
      is_minimized = [PcMcpWin32]::IsIconic($hWnd)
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
      if ($w.title -like "*$needle*" -or $w.process_name -like "*$needle*") {
        return [IntPtr][int64]$w.hwnd
      }
    }
    throw "No visible window matching: $needle"
  }
  return [PcMcpWin32]::GetForegroundWindow()
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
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
        if ($req.region) {
          $bx = [int]$req.region.x; $by = [int]$req.region.y
          $bw = [int]$req.region.width; $bh = [int]$req.region.height
        } elseif ($req.hwnd -or $req.title) {
          $hWnd = Find-TargetWindow $req
          if ([PcMcpWin32]::IsIconic($hWnd)) { [PcMcpWin32]::ShowWindow($hWnd, 9) | Out-Null; Start-Sleep -Milliseconds 120 }
          $rect = New-Object PcMcpWin32+RECT
          [PcMcpWin32]::GetWindowRect($hWnd, [ref]$rect) | Out-Null
          $bx = $rect.Left; $by = $rect.Top
          $bw = $rect.Right - $rect.Left; $bh = $rect.Bottom - $rect.Top
        } elseif ($null -ne $req.display_index) {
          $screens = [System.Windows.Forms.Screen]::AllScreens
          $idx = [int]$req.display_index
          if ($idx -lt 0 -or $idx -ge $screens.Length) { throw "Invalid display_index $idx (available: $($screens.Length))" }
          $b = $screens[$idx].Bounds
          $bx = $b.X; $by = $b.Y; $bw = $b.Width; $bh = $b.Height
        } else {
          $vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
          $bx = $vs.X; $by = $vs.Y; $bw = $vs.Width; $bh = $vs.Height
        }
        if ($bw -le 0 -or $bh -le 0) { throw "Invalid capture bounds ($bw x $bh)" }

        $bmp = New-Object System.Drawing.Bitmap($bw, $bh)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.CopyFromScreen($bx, $by, 0, 0, $bmp.Size)
        $g.Dispose()

        $outBmp = $bmp
        $maxW = if ($req.max_width) { [int]$req.max_width } else { 0 }
        if ($maxW -gt 0 -and $bmp.Width -gt $maxW) {
          $ratio = $maxW / [double]$bmp.Width
          $nh = [Math]::Max(1, [int][Math]::Round($bmp.Height * $ratio))
          $scaled = New-Object System.Drawing.Bitmap($maxW, $nh)
          $sg = [System.Drawing.Graphics]::FromImage($scaled)
          $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
          $sg.DrawImage($bmp, 0, 0, $maxW, $nh)
          $sg.Dispose()
          $bmp.Dispose()
          $outBmp = $scaled
        }

        $ms = New-Object System.IO.MemoryStream
        $outBmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $finalW = $outBmp.Width
        $finalH = $outBmp.Height
        $outBmp.Dispose()
        $bytes = $ms.ToArray()
        $ms.Dispose()

        $res = @{
          origin_x = $bx
          origin_y = $by
          capture_width = $bw
          capture_height = $bh
          image_width = $finalW
          image_height = $finalH
          screens = [System.Windows.Forms.Screen]::AllScreens.Length
          base64 = [Convert]::ToBase64String($bytes)
        }
      }
      'ui_tree' {
        $hWnd = Find-TargetWindow $req
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($hWnd)
        if ($null -eq $root) { throw "Cannot inspect UIAutomation element for hwnd $([int64]$hWnd)" }
        $maxItems = if ($req.max_items) { [int]$req.max_items } else { 120 }
        $maxDepth = if ($req.max_depth) { [int]$req.max_depth } else { 6 }
        $elements = New-Object System.Collections.ArrayList

        function Walk-Ui($el, [int]$depth) {
          if ($elements.Count -ge $maxItems -or $depth -gt $maxDepth -or $null -eq $el) { return }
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
          if ($elements.Count -ge $maxItems -or $depth -ge $maxDepth) { return }
          try {
            $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
            $child = $walker.GetFirstChild($el)
            while ($null -ne $child -and $elements.Count -lt $maxItems) {
              Walk-Ui $child ($depth + 1)
              $child = $walker.GetNextSibling($child)
            }
          } catch {}
        }

        Walk-Ui $root 0
        $res = @{
          hwnd = [int64]$hWnd
          window_title = $root.Current.Name
          count = $elements.Count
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
            [PcMcpWin32]::SetCursorPos([int]$req.from_x, [int]$req.from_y) | Out-Null
            Start-Sleep -Milliseconds 30
            [PcMcpWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 40
            $steps = 10
            for ($s = 1; $s -le $steps; $s++) {
              $ix = [int][Math]::Round($req.from_x + ($req.x - $req.from_x) * ($s / [double]$steps))
              $iy = [int][Math]::Round($req.from_y + ($req.y - $req.from_y) * ($s / [double]$steps))
              [PcMcpWin32]::SetCursorPos($ix, $iy) | Out-Null
              Start-Sleep -Milliseconds 12
            }
            [PcMcpWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
          }
          'scroll' {
            $delta = if ($req.delta) { [int]$req.delta } else { -360 }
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
          $parts = ([string]$req.keys) -split '\+' | Where-Object { $_.Trim() -ne '' }
          $vks = @()
          foreach ($p in $parts) { $vks += (Resolve-Vk $p) }
          foreach ($vk in $vks) {
            [PcMcpWin32]::keybd_event($vk, 0, 0, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 12
          }
          for ($i = $vks.Length - 1; $i -ge 0; $i--) {
            [PcMcpWin32]::keybd_event($vks[$i], 0, 0x0002, [UIntPtr]::Zero)
            Start-Sleep -Milliseconds 10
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
            $img = [System.Windows.Forms.Clipboard]::GetImage()
            $ms = New-Object System.IO.MemoryStream
            $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
            $w = $img.Width; $h = $img.Height
            $img.Dispose()
            $b64 = [Convert]::ToBase64String($ms.ToArray())
            $ms.Dispose()
            $res = @{ has_image = $true; width = $w; height = $h; base64 = $b64 }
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
    [Console]::Out.WriteLine($out)
    [Console]::Out.Flush()
  } catch {
    $errOut = @{ id = $reqId; ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
    [Console]::Out.WriteLine($errOut)
    [Console]::Out.Flush()
  }
}
