param([int]$Port = 19527)

$ErrorActionPreference = "Continue"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class XB {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, uint d, UIntPtr e);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte sc, uint f, UIntPtr e);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint c, uint t);
  [DllImport("imm32.dll")] public static extern IntPtr ImmGetDefaultIMEWnd(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit, Size=40)] public struct INPUT { [FieldOffset(0)] public uint type; [FieldOffset(8)] public KEYBDINPUT ki; }
  [DllImport("user32.dll")] public static extern uint SendInput(uint n, INPUT[] p, int cb);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool EnumWindows(MenuEnum cb, IntPtr p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  // Extended keys (Insert/Delete/Home/End/PgUp/PgDn/arrows) need KEYEVENTF_EXTENDEDKEY(0x0001);
  // without it the scan code (Insert=0x52) is decoded as the numeric keypad, so e.g.
  // "Shift+Insert" (Xshell paste) never reached the terminal -- seen as a stray CR instead.
  public static bool IsExtKey(byte vk) {
    if (vk == 0x2D || vk == 0x2E) return true;
    if (vk == 0x24 || vk == 0x23 || vk == 0x21 || vk == 0x22) return true;
    if (vk >= 0x25 && vk <= 0x28) return true;
    return false;
  }
  public static void Press(byte vk) {
    uint f = IsExtKey(vk) ? 1u : 0u;
    keybd_event(vk, (byte)MapVirtualKey(vk, 0), f, UIntPtr.Zero);
    System.Threading.Thread.Sleep(14);
    keybd_event(vk, (byte)MapVirtualKey(vk, 0), f | 2u, UIntPtr.Zero);
    System.Threading.Thread.Sleep(14);
  }
  // Lift Shift/Ctrl/Alt in case a modifier was left down by an interrupted sequence.
  public static void ReleaseMods() {
    keybd_event(0x10, 0, 2, UIntPtr.Zero);
    keybd_event(0x11, 0, 2, UIntPtr.Zero);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);
  }
  public static void Ctrl(byte vk) {
    keybd_event(0x11, 0, 0, UIntPtr.Zero); System.Threading.Thread.Sleep(30);
    Press(vk);
    keybd_event(0x11, 0, 2, UIntPtr.Zero); System.Threading.Thread.Sleep(30);
  }
  // VK_SHIFT + vk (used for Xshell paste: Shift+Insert)
  public static void Shift(byte vk) {
    keybd_event(0x10, 0, 2, UIntPtr.Zero); System.Threading.Thread.Sleep(20);   // make sure Shift is not stuck down
    keybd_event(0x10, 0, 0, UIntPtr.Zero); System.Threading.Thread.Sleep(30);
    Press(vk);
    keybd_event(0x10, 0, 2, UIntPtr.Zero); System.Threading.Thread.Sleep(30);
  }
  public static int UniType(string s) {
    int n = 0;
    foreach (char c in s) {
      if (c == (char)10 || c == (char)13) { Press(0x0D); n++; continue; }
      INPUT[] a = new INPUT[2];
      a[0].type = 1; a[0].ki.wScan = c; a[0].ki.dwFlags = 0x0004;
      a[1].type = 1; a[1].ki.wScan = c; a[1].ki.dwFlags = 0x0006;
      SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
      System.Threading.Thread.Sleep(18); n++;
    }
    return n;
  }
  // Xshell 的菜单栏下拉/右键菜单是**真正的 Win32 菜单弹窗**(类名 #32768, 还带一个 SysShadow 影子窗口)。
  // 它开着时键盘输入全被菜单当快捷键吃掉, 而**前台窗口仍返回 Xshell 主窗口** —— 所以旧代码只查
  // GetForegroundWindow 会放行(用户看到的就是"点了一下文件(F), 之后发的命令一个字都没进命令行")。
  // 不能用 GetGUIThreadInfo 的 GUI_INMENUMODE: Xshell 的菜单 loop 不在主窗口那个线程上, 实测菜单
  // 开着时 flags 仍然是 0。直接按"本进程有没有可见的 #32768 窗口"来找, 简单可靠。
  public delegate bool MenuEnum(IntPtr h, IntPtr p);
  static IntPtr menuHit = IntPtr.Zero;
  static bool MenuCb(IntPtr h, IntPtr p) {
    uint pid; GetWindowThreadProcessId(h, out pid);
    if (pid != (uint)p.ToInt64()) return true;
    if (!IsWindowVisible(h)) return true;
    System.Text.StringBuilder sb = new System.Text.StringBuilder(64);
    GetClassName(h, sb, 64);
    if (sb.ToString() == "#32768") { menuHit = h; return false; }
    return true;
  }
  public static IntPtr MenuPopup(IntPtr mainHwnd) {
    uint pid; GetWindowThreadProcessId(mainHwnd, out pid);
    menuHit = IntPtr.Zero;
    EnumWindows(MenuCb, new IntPtr((long)pid));
    return menuHit;
  }
  public static int ConvMode(IntPtr h) {
    IntPtr w = ImmGetDefaultIMEWnd(h);
    if (w == IntPtr.Zero) return -1;
    return (int)SendMessage(w, 0x0283, (IntPtr)0x0001, IntPtr.Zero);
  }
  public static string DragAll(IntPtr ch) {
    RECT r; GetClientRect(ch, out r);
    POINT a = new POINT(); a.X = 2; a.Y = 2; ClientToScreen(ch, ref a);
    POINT b = new POINT(); b.X = r.Right - 3; b.Y = r.Bottom - 3; ClientToScreen(ch, ref b);
    SetCursorPos(a.X, a.Y);
    System.Threading.Thread.Sleep(250);
    mouse_event(0x0002, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(150);
    for (int i = 1; i <= 12; i++) {
      SetCursorPos(a.X + (b.X - a.X) * i / 12, a.Y + (b.Y - a.Y) * i / 12);
      System.Threading.Thread.Sleep(40);
    }
    mouse_event(0x0004, 0, 0, 0, UIntPtr.Zero);
    System.Threading.Thread.Sleep(250);
    Ctrl(0x2D);
    System.Threading.Thread.Sleep(400);
    return "drag " + (b.X - a.X) + "x" + (b.Y - a.Y);
  }
}
"@

function Get-XShell {
  foreach ($n in @("Xshell","XshellCore")) {
    $p = Get-Process $n -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($p) { return $p }
  }
  return $null
}

function Focus-XShell {
  $p = Get-XShell
  if (-not $p) { return [IntPtr]::Zero }
  $h = $p.MainWindowHandle
  [void][XB]::ShowWindow($h, 9)
  [void][XB]::SetForegroundWindow($h)
  Start-Sleep -Milliseconds 450
  if ([XB]::GetForegroundWindow() -ne $h) {
    try { [void](New-Object -ComObject WScript.Shell).AppActivate($p.Id) } catch { }
    Start-Sleep -Milliseconds 500
  }
  return $h
}

# 菜单(文件(F)/编辑(E)… 以及右键菜单)是 Win32 菜单弹窗: 它开着时前台窗口**仍是 Xshell**, 但敲进去的
# 字符会被菜单当快捷键吃掉(用户实测: 点了一下「文件(F)」, 之后发出去的命令一个字都没进命令行)。
# 菜单持有键盘时按 ESC 只会被菜单用掉(把它关掉), 不会打到终端里正在跑的程序, 所以先 ESC 再打字。
function Clear-Menu($h) {
  $pp = [XB]::MenuPopup($h)
  if ($pp -eq [IntPtr]::Zero) { return "" }
  # 只有 Xshell 是前台窗口时才发 ESC —— 否则 ESC 会打到终端里正在跑的程序上
  if ([XB]::GetForegroundWindow() -ne $h) { return "ERR 菜单仍开着但 Xshell 不是前台窗口, 已拒绝发 ESC" }
  for ($i = 0; $i -lt 3 -and $pp -ne [IntPtr]::Zero; $i++) {
    [XB]::Press(0x1B)
    Start-Sleep -Milliseconds 300
    $pp = [XB]::MenuPopup($h)
  }
  if ($pp -ne [IntPtr]::Zero) { return "ERR 菜单(#32768)占着键盘, ESC 也没关掉, 已拒绝输入" }
  return "菜单已用 ESC 关掉"
}

function Get-CoreApp($root) {
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, "Xshell7::CoreApp")
  $e = [System.Windows.Automation.AutomationElement]::FromHandle($root)
  $c = $e.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
  if ($c) { return [IntPtr]$c.Current.NativeWindowHandle }
  return [IntPtr]::Zero
}

$listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
$listener.Start()
Write-Host "XB bridge v5 listening on 127.0.0.1:$Port (session 1) - Ctrl+C to stop"

while ($true) {
  $client = $listener.AcceptTcpClient()
  $out = ""
  try {
    $stream = $client.GetStream()
    $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
    $line = $reader.ReadLine()
    if ($null -eq $line) { $line = "" }
    $line = $line.Trim()
    $cmd = $line; $arg = ""
    $sp = $line.IndexOf(" ")
    if ($sp -ge 0) { $cmd = $line.Substring(0, $sp); $arg = $line.Substring($sp + 1) }

    if ($cmd -eq "ping") {
      $p = Get-XShell
      if ($p) { $out = "OK pid=" + $p.Id + " hwnd=" + $p.MainWindowHandle + " ime=0x" + ([XB]::ConvMode($p.MainWindowHandle)).ToString("X4") + " bver=3 title=" + $p.MainWindowTitle }
      else { $out = "ERR no xshell window" }
    }
    elseif ($cmd -eq "ime") {
      $p = Get-XShell
      if ($p) { $m = [XB]::ConvMode($p.MainWindowHandle); $out = "ime=0x" + $m.ToString("X4") + " native=" + (($m -band 0x0001) -ne 0) }
      else { $out = "ERR no window" }
    }
    elseif ($cmd -eq "type") {
      $h = Focus-XShell
      if ($h -eq [IntPtr]::Zero) { $out = "ERR no window" }
      else {
        $menu = Clear-Menu $h
        if ($menu -like "ERR*") { $out = $menu }
        else {
          $fg = [XB]::GetForegroundWindow()
          if ($fg -ne $h) { $out = "ERR focus not on xshell fg=" + $fg }
          else {
            $out = "OK typed " + [XB]::UniType($arg) + " [" + $arg + "]"
            if ($menu) { $out += " (" + $menu + ")" }
          }
        }
      }
    }
    elseif ($cmd -eq "ent") {
      $h = Focus-XShell
      if ($h -eq [IntPtr]::Zero) { $out = "ERR no window" }
      else {
        # 菜单开着时按回车 = 激活菜单项(可能弹出新建会话之类), 必须先收掉菜单
        $menu = Clear-Menu $h
        if ($menu -like "ERR*") { $out = $menu }
        else { [XB]::Press(0x0D); $out = if ($menu) { "OK enter (" + $menu + ")" } else { "OK enter" } }
      }
    }
    elseif ($cmd -eq "ctrl") {
      $h = Focus-XShell
      if ($h -eq [IntPtr]::Zero) { $out = "ERR no window" }
      else {
        $menu = Clear-Menu $h
        if ($menu -like "ERR*") { $out = $menu }
        else { [XB]::Ctrl(0x43); $out = if ($menu) { "OK ctrl-c (" + $menu + ")" } else { "OK ctrl-c" } }
      }
    }
    elseif ($cmd -eq "release") { [XB]::ReleaseMods(); $out = "OK released mods" }
    elseif ($cmd -eq "read") {
      $h = Focus-XShell
      if ($h -eq [IntPtr]::Zero) { $out = "ERR no window" }
      else {
        $ch = Get-CoreApp $h
        if ($ch -eq [IntPtr]::Zero) { $out = "ERR no CoreApp" }
        else {
          [void][XB]::DragAll($ch)
          Start-Sleep -Milliseconds 300
          $out = [string](Get-Clipboard -Raw -ErrorAction SilentlyContinue)
        }
      }
    }
    elseif ($cmd -eq "clip") { $out = [string](Get-Clipboard -Raw -ErrorAction SilentlyContinue) }
    elseif ($cmd -eq "paste") {
      $h = Focus-XShell
      if ($h -eq [IntPtr]::Zero) { $out = "ERR no window" }
      else {
        $menu = Clear-Menu $h
        if ($menu -like "ERR*") { $out = $menu }
        else {
          $fg = [XB]::GetForegroundWindow()
          if ($fg -ne $h) { $out = "ERR focus not on xshell fg=" + $fg }
          else {
          try {
            Set-Clipboard -Value $arg -ErrorAction Stop
            Start-Sleep -Milliseconds 120
            $back = [string](Get-Clipboard -Raw -ErrorAction SilentlyContinue)
            [XB]::Shift(0x2D)
            $out = "OK pasted len=" + $arg.Length + " clip=" + $back.Length
            if ($menu) { $out += " (" + $menu + ")" }
          } catch { $out = "ERR set-clipboard: " + $_.Exception.Message }
          }
        }
      }
    }
    elseif ($cmd -eq "shot") {
      $h = Focus-XShell
      if ($h -eq [IntPtr]::Zero) { $out = "ERR no window" }
      else {
        Start-Sleep -Milliseconds 400
        $r = New-Object XB+RECT
        [void][XB]::GetWindowRect($h, [ref]$r)
        $w = $r.Right - $r.Left; $ht = $r.Bottom - $r.Top
        $bmp = New-Object System.Drawing.Bitmap($w, $ht)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
        $bmp.Save((Join-Path $env:USERPROFILE "xsh_shot.png"), [System.Drawing.Imaging.ImageFormat]::Png)
        $g.Dispose(); $bmp.Dispose()
        $out = "OK shot " + $w + "x" + $ht
      }
    }
    elseif ($cmd -eq "exec") {
      $code = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($arg))
      $out = (& ([scriptblock]::Create($code)) 2>&1 | Out-String)
    }
    else { $out = "ERR unknown cmd [" + $cmd + "]" }
  } catch { $out = "EXC " + $_.Exception.Message }
  try {
    $w2 = New-Object System.IO.StreamWriter($client.GetStream(), (New-Object System.Text.UTF8Encoding($false)))
    $w2.Write($out); $w2.Write([char]10); $w2.Flush()
  } catch { }
  try { $client.Close() } catch { }
}
