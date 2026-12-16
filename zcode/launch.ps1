# ZCode 启动器(带底部速度栏)
# 1) 确保速度栏常驻程序(daemon.mjs)在运行;
# 2) 带本机调试端口启动 ZCode。ZCode 已在运行时,只有在它本来就带调试端口的情况下才直接切到前台,
#    否则询问是否重启(重启会中断正在执行的任务)。
# 启动器自身出错时不报错,退回普通方式启动 ZCode(只是不显示速度栏)。
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File launch.ps1 [-DryRun]
#   -DryRun: 只启动常驻程序,并输出将对 ZCode 执行的动作,不重启 ZCode、不弹窗
param([switch]$DryRun)

$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$port = 9333
$lockPort = 9334
$zcode = Join-Path $env:LOCALAPPDATA 'Programs\ZCode\ZCode.exe'
try {
    $cfg = Get-Content -LiteralPath (Join-Path $dir 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.port) { $port = [int]$cfg.port }
    if ($cfg.lockPort) { $lockPort = [int]$cfg.lockPort }
    if ($cfg.zcodeExe) { $zcode = [Environment]::ExpandEnvironmentVariables($cfg.zcodeExe) }
} catch {
    # 配置缺失或损坏时使用默认值
}

function Test-LocalPort([int]$number) {
    $client = New-Object Net.Sockets.TcpClient
    try {
        $result = $client.BeginConnect('127.0.0.1', $number, $null, $null)
        if (-not $result.AsyncWaitHandle.WaitOne(400)) { return $false }
        $client.EndConnect($result)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

# 启动器没有可见窗口,直接弹出的对话框可能被别的窗口挡住。
# 用一个置顶的隐形窗口做对话框的属主,让它出现在最前面。question=$true 时返回是否选了"是"。
function Show-Dialog([string]$text, [bool]$question) {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $owner = New-Object System.Windows.Forms.Form
    $owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
    $owner.ShowInTaskbar = $false
    $owner.TopMost = $true
    $owner.AllowTransparency = $true
    $owner.Opacity = 0
    $owner.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
    $owner.Location = [System.Drawing.Point]::new(-10000, -10000)
    $owner.Size = [System.Drawing.Size]::new(1, 1)
    $owner.Show()
    try {
        $buttons = [System.Windows.Forms.MessageBoxButtons]::OK
        if ($question) { $buttons = [System.Windows.Forms.MessageBoxButtons]::YesNo }
        $result = [System.Windows.Forms.MessageBox]::Show($owner, $text, 'ZCode 速度栏', $buttons, [System.Windows.Forms.MessageBoxIcon]::Question)
        return ($result -eq [System.Windows.Forms.DialogResult]::Yes)
    } finally {
        $owner.Close()
    }
}

function Start-ZCodePlain {
    try { Start-Process -FilePath $zcode | Out-Null } catch { }
}

# 1) 常驻程序(用单实例端口判断是否已在运行)
try {
    if (-not (Test-LocalPort $lockPort)) {
        $node = (Get-Command node -ErrorAction SilentlyContinue).Source
        # node 不在 PATH 里时,再看 nvm-windows 的当前版本目录
        if (-not $node -and $env:NVM_SYMLINK) {
            $candidate = Join-Path $env:NVM_SYMLINK 'node.exe'
            if (Test-Path -LiteralPath $candidate) { $node = $candidate }
        }
        if ($node) {
            Start-Process -FilePath $node -ArgumentList "`"$dir\daemon.mjs`"" -WindowStyle Hidden | Out-Null
            $deadline = (Get-Date).AddSeconds(8)
            while (-not (Test-LocalPort $lockPort) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
        }
        if (-not (Test-LocalPort $lockPort) -and -not $DryRun) {
            Show-Dialog "速度栏常驻程序没有启动成功(需要 Node.js 22.5 以上)。ZCode 照常启动,但不显示速度栏。日志: $dir\daemon.log" $false | Out-Null
        }
    }
} catch { }

# 2) ZCode
try {
    if (Test-LocalPort $port) {
        if ($DryRun) { Write-Output 'ZCode 已带调试端口运行:切换到前台'; return }
        Start-Process -FilePath $zcode | Out-Null
        return
    }

    $running = @(Get-Process -Name ZCode -ErrorAction SilentlyContinue)
    if ($running.Count -gt 0) {
        if ($DryRun) { Write-Output 'ZCode 正在运行但未带调试端口:需要重启后才有速度栏'; return }
        if (-not (Show-Dialog 'ZCode 正在运行,需要重启后才能显示底部速度栏。现在重启吗?正在执行的任务会被中断。' $true)) {
            Start-ZCodePlain
            return
        }
        $running | Stop-Process -Force -ErrorAction SilentlyContinue
        $deadline = (Get-Date).AddSeconds(10)
        while (@(Get-Process -Name ZCode -ErrorAction SilentlyContinue).Count -gt 0 -and (Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 250
        }
        Start-Sleep -Seconds 2
    }

    if ($DryRun) { Write-Output "将启动: `"$zcode`" --remote-debugging-port=$port"; return }
    try {
        Start-Process -FilePath $zcode -ArgumentList "--remote-debugging-port=$port" | Out-Null
    } catch {
        Start-ZCodePlain
    }
} catch {
    if ($DryRun) { Write-Output "启动器出错: $($_.Exception.Message)" }
    Start-ZCodePlain
}
