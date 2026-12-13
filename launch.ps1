# ZCode 启动器(带底部速度栏)
# 1) 确保速度栏常驻程序(daemon.mjs)在运行;
# 2) 带本机调试端口启动 ZCode。ZCode 已在运行时,只有在它本来就带调试端口的情况下才直接切到前台,
#    否则询问是否重启(重启会中断正在执行的任务)。
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File launch.ps1 [-DryRun]
#   -DryRun: 只启动常驻程序,并输出将对 ZCode 执行的动作,不重启 ZCode、不弹窗
param([switch]$DryRun)

$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$cfg = Get-Content -LiteralPath (Join-Path $dir 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$zcode = [Environment]::ExpandEnvironmentVariables($cfg.zcodeExe)

function Test-LocalPort([int]$port) {
    $client = New-Object Net.Sockets.TcpClient
    try {
        $result = $client.BeginConnect('127.0.0.1', $port, $null, $null)
        if (-not $result.AsyncWaitHandle.WaitOne(400)) { return $false }
        $client.EndConnect($result)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

function Notify([string]$text) {
    if ($DryRun) { Write-Output $text; return }
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show($text, 'ZCode 速度栏') | Out-Null
}

# 1) 常驻程序(用单实例端口判断是否已在运行)
if (-not (Test-LocalPort $cfg.lockPort)) {
    $node = (Get-Command node -ErrorAction SilentlyContinue).Source
    # node 不在 PATH 里时,再看 nvm-windows 的当前版本目录
    if (-not $node -and $env:NVM_SYMLINK) {
        $candidate = Join-Path $env:NVM_SYMLINK 'node.exe'
        if (Test-Path -LiteralPath $candidate) { $node = $candidate }
    }
    if ($node) {
        Start-Process -FilePath $node -ArgumentList "`"$dir\daemon.mjs`"" -WindowStyle Hidden | Out-Null
        $deadline = (Get-Date).AddSeconds(8)
        while (-not (Test-LocalPort $cfg.lockPort) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }
    }
    if (-not (Test-LocalPort $cfg.lockPort)) {
        Notify "速度栏常驻程序没有启动成功(需要 Node.js 22.5 以上)。ZCode 照常启动,但不显示速度栏。日志: $dir\daemon.log"
    }
}

# 2) ZCode
if (Test-LocalPort $cfg.port) {
    if ($DryRun) { Write-Output 'ZCode 已带调试端口运行:切换到前台'; return }
    Start-Process -FilePath $zcode | Out-Null
    return
}

if (Get-Process -Name ZCode -ErrorAction SilentlyContinue) {
    if ($DryRun) { Write-Output 'ZCode 正在运行但未带调试端口:需要重启后才有速度栏'; return }
    $answer = [System.Windows.Forms.MessageBox]::Show(
        'ZCode 正在运行,需要重启后才能显示底部速度栏。现在重启吗?正在执行的任务会被中断。',
        'ZCode 速度栏', [System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Question)
    if ($answer -ne [System.Windows.Forms.DialogResult]::Yes) {
        Start-Process -FilePath $zcode | Out-Null
        return
    }
    Get-Process -Name ZCode -ErrorAction SilentlyContinue | Stop-Process -Force
    $deadline = (Get-Date).AddSeconds(10)
    while ((Get-Process -Name ZCode -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
    Start-Sleep -Seconds 2
}

if ($DryRun) { Write-Output "将启动: `"$zcode`" --remote-debugging-port=$($cfg.port)"; return }
Start-Process -FilePath $zcode -ArgumentList "--remote-debugging-port=$($cfg.port)" | Out-Null
