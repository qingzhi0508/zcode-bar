# Claude 桌面版悬浮条:一个透明、置顶、不拦截鼠标的小窗口,贴在 Claude 窗口里输入框的上方(右端与输入框的右边缘对齐),
# 显示 stats.mjs 算出的指标(轮数与步数、估算速率、累计 token、缓存命中率、上下文占用)。
# 位置通过系统的界面辅助功能接口(UI Automation,只读取)确定。
# 悬浮条压住上方的对话内容时,会在文字下面垫一层与背景同色的半透明底,保证文字看得清;没有压住内容时不显示底色。
# Claude 窗口最小化、或悬浮条所在位置被其他窗口盖住时,悬浮条自动隐藏。
# 它不修改 Claude 的任何文件,也不依赖 Claude 的启动方式。
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File overlay.ps1
#       已经有一个悬浮条在运行时再运行一次,会让原来那个退出,由新的接管(相当于重启)
$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$statsFile = Join-Path $dir 'stats.json'
$logFile = Join-Path $dir 'overlay.log'
$lockPort = 9336
try {
    $cfg = Get-Content -LiteralPath (Join-Path $dir 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.lockPort) { $lockPort = [int]$cfg.lockPort }
} catch { }

# ---- 单实例:重复运行时,通知已经在运行的那个退出,拿到所有权后由本实例接管 ----
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\zcode-bar-claude-overlay', [ref]$createdNew)
$script:stopEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, 'Local\zcode-bar-claude-overlay-stop')
if (-not $createdNew) {
    [void]$script:stopEvent.Set()
    $taken = $false
    try { $taken = $mutex.WaitOne(5000) } catch [System.Threading.AbandonedMutexException] { $taken = $true }
    if (-not $taken) { exit 0 }
    [void]$script:stopEvent.Reset()
}

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class CB {
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int index, int value);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attribute, out RECT value, int size);
    [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr h, int attribute, out int value, int size);
}
'@
# 让窗口坐标与屏幕像素一一对应(必须在创建任何窗口之前调用)
[void][CB]::SetProcessDPIAware()

function Test-LocalPort([int]$number) {
    $client = New-Object Net.Sockets.TcpClient
    try {
        $result = $client.BeginConnect('127.0.0.1', $number, $null, $null)
        if (-not $result.AsyncWaitHandle.WaitOne(300)) { return $false }
        $client.EndConnect($result)
        return $true
    } catch { return $false } finally { $client.Close() }
}

function Format-Tokens($n) {
    if ($null -eq $n) { return '-' }
    if ($n -ge 1000000000) { return ($n / 1000000000).ToString('0.00') + 'G' }
    if ($n -ge 1000000) { return ($n / 1000000).ToString('0.0') + 'M' }
    if ($n -ge 1000) { return ($n / 1000).ToString('0.0') + 'k' }
    return [string]$n
}

# ---- 悬浮条窗口 ----
$script:win = New-Object System.Windows.Window
$win.WindowStyle = [System.Windows.WindowStyle]::None
$win.AllowsTransparency = $true
$win.Background = [System.Windows.Media.Brushes]::Transparent
$win.ResizeMode = [System.Windows.ResizeMode]::NoResize
$win.Topmost = $true
$win.ShowInTaskbar = $false
$win.ShowActivated = $false
$win.Focusable = $false
$win.IsHitTestVisible = $false
$win.Height = 24
# 宽度跟随文字长度
$win.SizeToContent = [System.Windows.SizeToContent]::Width

# 文字分成两组:轮数、步数、速率;累计 token、缓存命中率、上下文占用。
# 输入框上方放得下时排成一行;放不下(窗口很窄)时上下两组各占一行。
$font = [System.Windows.Media.FontFamily]::new('Segoe UI, Microsoft YaHei UI')
$script:textColor = [System.Windows.Media.SolidColorBrush]::new([System.Windows.Media.Color]::FromRgb(0x52, 0x52, 0x5B))
$script:idleColor = [System.Windows.Media.SolidColorBrush]::new([System.Windows.Media.Color]::FromRgb(0x80, 0x80, 0x80))
$script:runningColor = [System.Windows.Media.SolidColorBrush]::new([System.Windows.Media.Color]::FromRgb(0x16, 0xA3, 0x4A))

function New-Text([string]$text, $parent) {
    $t = New-Object System.Windows.Controls.TextBlock
    $t.Text = $text
    $t.FontFamily = $font
    $t.FontSize = 12
    $t.Foreground = $script:textColor
    $t.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
    [void]$parent.Children.Add($t)
    return $t
}

$script:group1 = New-Object System.Windows.Controls.StackPanel
$script:group1.Orientation = [System.Windows.Controls.Orientation]::Horizontal
$script:group2 = New-Object System.Windows.Controls.StackPanel
$script:group2.Orientation = [System.Windows.Controls.Orientation]::Horizontal
$script:panel = New-Object System.Windows.Controls.StackPanel
$script:panel.Orientation = [System.Windows.Controls.Orientation]::Horizontal
$script:panel.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
$script:panel.Margin = '6,0'

$script:dot = [System.Windows.Shapes.Ellipse]::new()
$dot.Width = 6; $dot.Height = 6
$dot.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
$dot.Margin = '0,0,6,0'
$dot.Fill = $script:idleColor
[void]$script:group1.Children.Add($dot)
$script:tpsText = New-Text '' $script:group1
$script:tokText = New-Text '' $script:group2
$script:ring = [System.Windows.Shapes.Ellipse]::new()
$ring.Width = 14; $ring.Height = 14
$ring.StrokeThickness = 1.6
$ring.Stroke = $script:textColor
$ring.Fill = [System.Windows.Media.Brushes]::Transparent
$ring.VerticalAlignment = [System.Windows.VerticalAlignment]::Center
$ring.Margin = '8,0,4,0'
# 圆环从 12 点方向开始画
$ring.RenderTransformOrigin = [System.Windows.Point]::new(0.5, 0.5)
$ring.RenderTransform = [System.Windows.Media.RotateTransform]::new(-90)
$script:ringDash = [System.Windows.Media.DoubleCollection]::new()
$ring.StrokeDashArray = $script:ringDash
[void]$script:group2.Children.Add($ring)
$script:ctxText = New-Text '' $script:group2
# 两组之间留一点空隙,改成上下两行时不占位置
$script:gap = New-Object System.Windows.Controls.TextBlock
$script:gap.Text = '   '
$script:gap.FontSize = 12
[void]$script:panel.Children.Add($script:group1)
[void]$script:panel.Children.Add($script:gap)
[void]$script:panel.Children.Add($script:group2)

# 压住对话内容时垫在文字下面的底色(颜色跟随 Claude 的背景)
$script:pillBrush = [System.Windows.Media.SolidColorBrush]::new([System.Windows.Media.Color]::FromArgb(0xEE, 0xFF, 0xFF, 0xFF))
$script:pill = New-Object System.Windows.Controls.Border
$script:pill.CornerRadius = [System.Windows.CornerRadius]::new(5)
$script:pill.Background = $script:pillBrush
$script:pill.Opacity = 0
$grid = New-Object System.Windows.Controls.Grid
[void]$grid.Children.Add($script:pill)
[void]$grid.Children.Add($script:panel)
$win.Content = $grid

# 窗口句柄创建后设置扩展样式:分层、鼠标穿透、不在任务栏和 Alt+Tab 里出现、不抢焦点
$win.Add_SourceInitialized({
    $h = (New-Object System.Windows.Interop.WindowInteropHelper($script:win)).Handle
    $ex = [CB]::GetWindowLong($h, -20)
    [void][CB]::SetWindowLong($h, -20, ($ex -bor 0x80000 -bor 0x20 -bor 0x80 -bor 0x08000000))
})

# ---- 每次刷新 ----
$script:claudeHwnd = [IntPtr]::Zero
$script:findAt = [DateTime]::MinValue
$script:shown = $false
$script:themeAt = [DateTime]::MinValue
$script:daemonAt = [DateTime]::MinValue
$script:layoutAt = [DateTime]::MinValue
$script:layout = $null
$script:stacked = $false
$script:pillOn = $false
$script:reason = ''
$AE = [System.Windows.Automation.AutomationElement]

function Find-ClaudeWindow {
    # 每 2 秒重新查找一次 Claude 的主窗口(查找本身比较慢)
    if ([CB]::IsWindow($script:claudeHwnd) -and ((Get-Date) - $script:findAt).TotalSeconds -lt 2) { return $script:claudeHwnd }
    $script:findAt = Get-Date
    $script:claudeHwnd = [IntPtr]::Zero
    foreach ($p in [System.Diagnostics.Process]::GetProcessesByName('claude')) {
        try {
            # 优先用标题为 Claude 的主窗口;找不到时退回任意一个有主窗口的进程
            if ($p.MainWindowHandle -eq [IntPtr]::Zero) { continue }
            $script:claudeHwnd = $p.MainWindowHandle
            if ($p.MainWindowTitle -eq 'Claude') { break }
        } catch { }
    }
    return $script:claudeHwnd
}

# 读取 Claude 窗口里输入框的位置(只读取,不操作):
#   BoxLeft / BoxRight  输入框的左右边缘(悬浮条的右端与右边缘对齐,不能伸到左边缘以外)
#   BoxTop              输入框的上边缘(悬浮条放在它上方)
#   ContentBottom       输入框正上方对话内容的最低位置(没有内容时为 0),用来判断悬浮条会不会压住内容
#   ContextPct          Claude 自己显示的上下文占用百分比(例如按钮名称 "Context 280.2K / 400K (70%)"),读不到时为 $null
# 读不到时返回 $null。
function Get-ClaudeLayout([IntPtr]$hwnd) {
    try {
        $root = $AE::FromHandle($hwnd)
        $cond = New-Object System.Windows.Automation.AndCondition(
            (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)),
            (New-Object System.Windows.Automation.PropertyCondition($AE::NameProperty, 'Prompt')))
        $edit = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
        if (-not $edit) { return $null }
        $pr = $edit.Current.BoundingRectangle
        if ($pr.IsEmpty -or $pr.Width -le 0) { return $null }

        # 输入区域的外框比文字输入区域高(上下各留了空隙):沿父级向上找第一个比输入区域高的容器,它的上边缘就是输入框的上边缘
        $boxTop = $pr.Top - 11
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        $node = $walker.GetParent($edit)
        for ($i = 0; $i -lt 4 -and $node; $i++) {
            $nr = $node.Current.BoundingRectangle
            if (-not $nr.IsEmpty -and $nr.Height -ge $pr.Height + 8 -and $nr.Width -ge $pr.Width) { $boxTop = $nr.Top; break }
            $node = $walker.GetParent($node)
        }

        $boxLeft = $pr.Left - 44
        $boxRight = $pr.Right + 8
        $contentBottom = 0
        $contextPct = $null
        $containers = @([System.Windows.Automation.ControlType]::Group, [System.Windows.Automation.ControlType]::Pane,
            [System.Windows.Automation.ControlType]::Document, [System.Windows.Automation.ControlType]::StatusBar,
            [System.Windows.Automation.ControlType]::Thumb, [System.Windows.Automation.ControlType]::ScrollBar)
        foreach ($e in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) {
            $r = $e.Current.BoundingRectangle
            if ($r.IsEmpty -or $r.Width -le 0 -or $e.Current.IsOffscreen) { continue }
            $ct = $e.Current.ControlType
            if ($ct -eq [System.Windows.Automation.ControlType]::Button) {
                # 输入框左侧的按钮(加号):输入框的左边缘在它左边一点
                if ($r.Width -ge 20 -and $r.Right -le $pr.Left -and $r.Top -ge $pr.Top - 4 -and $r.Bottom -le $pr.Bottom + 4) {
                    $boxLeft = [Math]::Min($boxLeft, $r.Left - 8)
                } elseif ($r.Top -ge $pr.Bottom -and $e.Current.Name -match '^Context\s+[\d.]+\s*[KMB]?\s*/\s*[\d.]+\s*[KMB]?\s*\((\d+)%\)') {
                    $contextPct = [int]$Matches[1]
                }
            } elseif ($r.Bottom -gt $boxTop - 44 -and $r.Bottom -le $boxTop -and $r.Right -gt $boxLeft -and $r.Left -lt $boxRight -and $containers -notcontains $ct) {
                # 输入框正上方、左右落在输入框范围内的对话内容,取其中最低的位置(容器类的元素不算内容)
                $contentBottom = [Math]::Max($contentBottom, $r.Bottom)
            }
        }
        return [pscustomobject]@{
            BoxLeft = [double]$boxLeft
            BoxRight = [double]$boxRight
            BoxTop = [double]$boxTop
            ContentBottom = [double]$contentBottom
            ContextPct = $contextPct
        }
    } catch {
        return $null
    }
}

function Set-Visible([bool]$on) {
    if ($on -eq $script:shown) { return }
    $script:shown = $on
    if ($on) { $script:win.Show() } else { $script:win.Hide() }
}

# 把悬浮条显示或隐藏的原因记到 overlay.log(原因变化时才写一行),不显示时方便查原因
function Note-Reason([string]$why) {
    if ($why -eq $script:reason) { return }
    $script:reason = $why
    try {
        if ((Test-Path -LiteralPath $logFile) -and (Get-Item -LiteralPath $logFile).Length -gt 256KB) { Remove-Item -LiteralPath $logFile -Force }
        [System.IO.File]::AppendAllText($logFile, ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + ' ' + $why + "`r`n"), [System.Text.Encoding]::UTF8)
    } catch { }
}

function Hide-For([string]$why) {
    Note-Reason $why
    Set-Visible $false
}

function Stop-Overlay {
    # 收到新实例的接管通知:关掉窗口并结束消息循环,本进程随之退出
    $timer.Stop()
    Set-Visible $false
    [System.Windows.Threading.Dispatcher]::CurrentDispatcher.InvokeShutdown()
}

function Read-Stats {
    try {
        if (-not (Test-Path -LiteralPath $statsFile)) { return $null }
        if (((Get-Date) - (Get-Item -LiteralPath $statsFile).LastWriteTime).TotalSeconds -gt 15) { return $null }
        # 读取时允许统计程序同时替换这个文件(它是写完临时文件后改名覆盖的),否则赶上的时候那次写入会失败
        $share = [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete
        $stream = [System.IO.File]::Open($statsFile, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)
        try {
            $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
            try { $text = $reader.ReadToEnd() } finally { $reader.Dispose() }
        } finally { $stream.Dispose() }
        return ($text | ConvertFrom-Json)
    } catch { return $null }
}

function Update-Theme([int]$x, [int]$y, [int]$w, [int]$h) {
    # 每 1 秒在悬浮条上沿取 5 个点的颜色(这一条没有文字),取明暗排在中间的那个:
    # 用来判断 Claude 当前是深色还是浅色界面,同时作为垫底的底色
    if (((Get-Date) - $script:themeAt).TotalSeconds -lt 1) { return }
    $script:themeAt = Get-Date
    try {
        $bmp = New-Object System.Drawing.Bitmap 1, 1
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $samples = @()
        foreach ($fx in @(0.03, 0.25, 0.5, 0.75, 0.97)) {
            $g.CopyFromScreen([int]($x + $fx * $w), ($y + 1), 0, 0, $bmp.Size)
            $samples += $bmp.GetPixel(0, 0)
        }
        $g.Dispose()
        $bmp.Dispose()
        $sorted = @($samples | Sort-Object { 0.299 * $_.R + 0.587 * $_.G + 0.114 * $_.B })
        $c = $sorted[2]
        $luminance = 0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B
        $script:textColor.Color = if ($luminance -lt 128) { [System.Windows.Media.Color]::FromRgb(0xD4, 0xD4, 0xD8) } else { [System.Windows.Media.Color]::FromRgb(0x52, 0x52, 0x5B) }
        $script:pillBrush.Color = [System.Windows.Media.Color]::FromArgb(0xEE, $c.R, $c.G, $c.B)
    } catch { }
}

function Render($s) {
    $rate = '-'
    if ($null -ne $s.tokPerSec) { $rate = [string][Math]::Round([double]$s.tokPerSec) }
    $script:tpsText.Text = "第 $($s.turn) 轮 · $($s.steps) 步 · ~$rate tok/s"
    $hit = '-'
    if ($null -ne $s.cacheHit) { $hit = [string]$s.cacheHit + '%' }
    $script:tokText.Text = "$(Format-Tokens $s.total) tok · 缓存 $hit"
    # 上下文占用优先用 Claude 自己显示的数字(对应正在查看的会话,上限按模型区分);读不到时按记录里的 token 数估算
    $pct = $null
    if ($null -ne $script:layout.ContextPct) {
        $pct = [double]$script:layout.ContextPct
    } elseif ($null -ne $s.ctxTokens -and $s.contextWindow) {
        $pct = [Math]::Max(0, [Math]::Min(100, [double]$s.ctxTokens / [double]$s.contextWindow * 100))
    }
    if ($null -eq $pct) {
        $script:ctxText.Text = '-'
        $script:ring.StrokeDashArray = $null
    } else {
        $script:ctxText.Text = ([string][Math]::Round($pct)) + '%'
        $circumference = 2 * [Math]::PI * 6.2
        $script:ringDash.Clear()
        [void]$script:ringDash.Add($circumference * $pct / 100)
        [void]$script:ringDash.Add($circumference)
        $script:ring.StrokeDashArray = $script:ringDash
    }
    $script:dot.Fill = if ([bool]$s.running) { $script:runningColor } else { $script:idleColor }
}

function Get-DesiredWidth($element) {
    # 元素按内容自然排开需要的宽度(不依赖窗口是否已经显示)
    $element.Measure((New-Object System.Windows.Size([double]::PositiveInfinity, [double]::PositiveInfinity)))
    return [double]$element.DesiredSize.Width
}

function Set-Stacked([bool]$on) {
    if ($on -eq $script:stacked) { return }
    $script:stacked = $on
    $script:panel.Orientation = if ($on) { [System.Windows.Controls.Orientation]::Vertical } else { [System.Windows.Controls.Orientation]::Horizontal }
    $script:gap.Visibility = if ($on) { [System.Windows.Visibility]::Collapsed } else { [System.Windows.Visibility]::Visible }
    $script:panel.Margin = if ($on) { '6,1' } else { '6,0' }
    $script:win.Height = if ($on) { 34 } else { 24 }
}

function Ensure-Daemon {
    # 统计程序负责写 stats.json;它没在运行时把它拉起来(最多每 10 秒尝试一次)
    if (((Get-Date) - $script:daemonAt).TotalSeconds -lt 10) { return }
    $script:daemonAt = Get-Date
    if (Test-LocalPort $lockPort) { return }
    $node = (Get-Command node -ErrorAction SilentlyContinue).Source
    if (-not $node -and $env:NVM_SYMLINK) {
        $candidate = Join-Path $env:NVM_SYMLINK 'node.exe'
        if (Test-Path -LiteralPath $candidate) { $node = $candidate }
    }
    if ($node) { Start-Process -FilePath $node -ArgumentList "`"$dir\stats.mjs`"" -WindowStyle Hidden | Out-Null }
}

function Tick {
    try {
        if ($script:stopEvent.WaitOne(0)) { Stop-Overlay; return }
        $hwnd = Find-ClaudeWindow
        if ($hwnd -eq [IntPtr]::Zero) { Hide-For '没有找到 Claude 窗口'; return }
        Ensure-Daemon
        $cloaked = 0
        [void][CB]::DwmGetWindowAttribute($hwnd, 14, [ref]$cloaked, 4)
        if (-not [CB]::IsWindowVisible($hwnd) -or [CB]::IsIconic($hwnd) -or $cloaked -ne 0) { Hide-For 'Claude 窗口最小化或不在当前桌面'; return }

        $stats = Read-Stats
        if ($null -eq $stats) { Hide-For '没有统计数据(stats.json 不存在,或超过 15 秒没有更新)'; return }

        # 输入框的位置每 1.5 秒读取一次(读取比较慢);读不到时先不显示
        if ($null -eq $script:layout -or ((Get-Date) - $script:layoutAt).TotalSeconds -ge 1.5) {
            $script:layoutAt = Get-Date
            $script:layout = Get-ClaudeLayout $hwnd
        }
        if ($null -eq $script:layout) { Hide-For '读不到输入框的位置'; return }
        Render $stats

        # 文字排成一行需要的宽度(含两侧留白);放不下时改成上下两行再试
        $w1 = Get-DesiredWidth $script:group1
        $w2 = Get-DesiredWidth $script:group2
        $wide = $w1 + $w2 + (Get-DesiredWidth $script:gap) + 12
        $avail = $script:layout.BoxRight - $script:layout.BoxLeft
        if ($script:stacked) {
            # 回到一行要留出余量,避免数字位数变化时在两种排法之间来回切换
            if ($wide + 16 -le $avail) { Set-Stacked $false }
        } elseif ($wide -gt $avail) {
            Set-Stacked $true
        }
        $w = [int][Math]::Ceiling($(if ($script:stacked) { [Math]::Max($w1, $w2) + 12 } else { $wide }))
        if ($w -gt $avail) { Hide-For ('输入框上方放不下:需要 {0}px,输入框宽 {1}px' -f $w, [int]$avail); return }
        $h = [int]$script:win.Height

        $r = New-Object CB+RECT
        if ([CB]::DwmGetWindowAttribute($hwnd, 9, [ref]$r, 16) -ne 0) { [void][CB]::GetWindowRect($hwnd, [ref]$r) }
        # 贴在输入框上方(相隔 4px),右端与输入框的右边缘对齐
        $x = [int]($script:layout.BoxRight - $w)
        $y = [int]($script:layout.BoxTop - 4 - $h)
        if ($y -lt $r.T) { Hide-For '输入框上方没有空间'; return }

        # 悬浮条所在位置露出来的必须是 Claude 自己的窗口(被别的窗口盖住时隐藏;鼠标穿透的悬浮条自身不会被算进去)
        $pt = New-Object CB+POINT
        $pt.X = $x + [int]($w / 2); $pt.Y = $y + [int]($h / 2)
        $under = [CB]::WindowFromPoint($pt)
        if ($under -eq [IntPtr]::Zero -or [CB]::GetAncestor($under, 2) -ne $hwnd) { Hide-For '悬浮条的位置被其他窗口盖住'; return }

        $script:win.Left = $x
        $script:win.Top = $y
        Set-Visible $true
        Note-Reason '显示'

        # 压住对话内容时垫一层底色;刚切换时先重新取一次背景颜色
        $pillOn = $script:layout.ContentBottom -gt $y + 2
        if ($pillOn -ne $script:pillOn) { $script:pillOn = $pillOn; $script:themeAt = [DateTime]::MinValue }
        Update-Theme $x $y $w $h
        $script:pill.Opacity = if ($script:pillOn) { 0.94 } else { 0 }
    } catch {
        Hide-For ('出错: ' + $_.Exception.Message)
    }
}

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(350)
$timer.Add_Tick({ Tick })
$timer.Start()
[System.Windows.Threading.Dispatcher]::Run()
