# 安装:检查运行环境,并在桌面创建「ZCode（速率栏）」快捷方式。可重复运行。
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Warning '没有找到 Node.js。速度栏的常驻程序需要 Node.js 22.5 或更高版本,请先安装。'
} else {
    $major = [int](& node -p "process.versions.node.split('.')[0]")
    if ($major -lt 22) { Write-Warning "Node.js 版本过低(当前 $(node -v)),需要 22.5 或更高版本。" }
}

$zcode = Join-Path $env:LOCALAPPDATA 'Programs\ZCode\ZCode.exe'
if (-not (Test-Path -LiteralPath $zcode)) {
    Write-Warning "没有在默认位置找到 ZCode: $zcode。如果装在别处,请修改 config.json 里的 zcodeExe。"
}

$desktop = [Environment]::GetFolderPath('Desktop')
$name = 'ZCode' + [char]0xFF08 + '速度栏' + [char]0xFF09 + '.lnk'
$lnk = Join-Path $desktop $name
$shell = New-Object -ComObject WScript.Shell
$s = $shell.CreateShortcut($lnk)
$s.TargetPath = Join-Path $env:SystemRoot 'System32\conhost.exe'
$s.Arguments = '--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $dir 'launch.ps1') + '"'
$s.IconLocation = $zcode + ',0'
$s.WorkingDirectory = $dir
$s.Description = '启动 ZCode,并在窗口底部显示速度栏'
$s.Save()
Write-Output "已创建快捷方式: $lnk"
