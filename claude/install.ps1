# Claude 桌面版底部速度栏(悬浮条)的安装脚本(仅 Windows)。可重复运行。
# 在"启动"文件夹里放一个快捷方式,让悬浮条开机自动运行;悬浮条自己会在 Claude 运行时拉起统计程序(stats.mjs)。
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 [-Restore]
#   -Restore: 撤销本脚本做过的修改(删除开机启动项)
param([switch]$Restore)

$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$startupLnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'zcode-bar-claude-overlay.lnk'
$conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'

if ($Restore) {
    if (Test-Path -LiteralPath $startupLnk) { Remove-Item -LiteralPath $startupLnk -Force; Write-Output "已删除: $startupLnk" }
    Write-Output '已撤销。正在运行的悬浮条和统计程序会继续运行,可在任务管理器里结束命令行含 zcode-bar\claude 的 powershell.exe 和 node.exe。'
    return
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Warning '没有找到 Node.js。悬浮条的统计程序需要 Node.js 22.5 或更高版本,请先安装。'
} else {
    $major = [int](& node -p "process.versions.node.split('.')[0]")
    if ($major -lt 22) { Write-Warning "Node.js 版本过低(当前 $(node -v)),需要 22.5 或更高版本。" }
}

$shell = New-Object -ComObject WScript.Shell
$s = $shell.CreateShortcut($startupLnk)
$s.TargetPath = $conhost
$s.Arguments = '--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $dir 'overlay.ps1') + '"'
$s.WorkingDirectory = $dir
$s.Description = 'Claude 桌面版底部速度栏(悬浮条)'
$s.Save()
Write-Output "已设置开机启动: $startupLnk"
