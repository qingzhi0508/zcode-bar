# 安装(仅 Windows),让速度栏在平时打开 ZCode 时就能显示。可重复运行。
#   1) 给开始菜单和桌面原有的 ZCode 快捷方式加上调试端口参数(uTools、开始菜单、桌面等方式打开 ZCode 都会经过它们);
#   2) 在"启动"文件夹里放一个快捷方式,让速度栏常驻程序开机自动运行;
#   3) 在桌面创建「ZCode（速率栏）」快捷方式:ZCode 正在运行但没带调试端口时,用它重启。
# 原有的 ZCode 快捷方式会先备份为 ZCode.lnk.zcode-bar.bak。
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 [-Restore]
#   -Restore: 撤销本脚本做过的修改(恢复 ZCode 快捷方式,删除开机启动项和「ZCode（速率栏）」快捷方式)
param([switch]$Restore)

$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$zcode = Join-Path $env:LOCALAPPDATA 'Programs\ZCode\ZCode.exe'
$port = 9333
try {
    $cfg = Get-Content -LiteralPath (Join-Path $dir 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.zcodeExe) { $zcode = [Environment]::ExpandEnvironmentVariables($cfg.zcodeExe) }
    if ($cfg.port) { $port = [int]$cfg.port }
} catch { }

$shell = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath('Desktop')
$originals = @(
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\ZCode.lnk'),
    (Join-Path $desktop 'ZCode.lnk')
) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) }
$barName = 'ZCode' + [char]0xFF08 + '速度栏' + [char]0xFF09 + '.lnk'
$barLnk = Join-Path $desktop $barName
$startupLnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'zcode-bar-daemon.lnk'
$conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'

if ($Restore) {
    foreach ($lnk in $originals + @((Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\ZCode.lnk'), (Join-Path $desktop 'ZCode.lnk'))) {
        $backup = "$lnk.zcode-bar.bak"
        if (Test-Path -LiteralPath $backup) {
            Copy-Item -LiteralPath $backup -Destination $lnk -Force
            Remove-Item -LiteralPath $backup -Force
            Write-Output "已恢复快捷方式: $lnk"
        }
    }
    foreach ($extra in @($startupLnk, $barLnk)) {
        if (Test-Path -LiteralPath $extra) { Remove-Item -LiteralPath $extra -Force; Write-Output "已删除: $extra" }
    }
    Write-Output '已撤销。正在运行的常驻程序会在结束 ZCode 后继续运行,可在任务管理器里结束命令行含 zcode-bar\daemon.mjs 的 node.exe。'
    return
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Warning '没有找到 Node.js。速度栏的常驻程序需要 Node.js 22.5 或更高版本,请先安装。'
} else {
    $major = [int](& node -p "process.versions.node.split('.')[0]")
    if ($major -lt 22) { Write-Warning "Node.js 版本过低(当前 $(node -v)),需要 22.5 或更高版本。" }
}
if (-not (Test-Path -LiteralPath $zcode)) {
    Write-Warning "没有在默认位置找到 ZCode: $zcode。如果装在别处,请修改 config.json 里的 zcodeExe。"
}

# 1) 原有的 ZCode 快捷方式:加上调试端口参数
$flag = "--remote-debugging-port=$port"
foreach ($lnk in $originals) {
    $s = $shell.CreateShortcut($lnk)
    if ($s.Arguments -match '--remote-debugging-port') { Write-Output "已是带调试端口: $lnk"; continue }
    $backup = "$lnk.zcode-bar.bak"
    if (-not (Test-Path -LiteralPath $backup)) { Copy-Item -LiteralPath $lnk -Destination $backup }
    $s.Arguments = (($s.Arguments + ' ' + $flag).Trim())
    $s.Save()
    Write-Output "已加调试端口参数(备份为 $backup): $lnk"
}

# 2) 开机启动常驻程序
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node -and $env:NVM_SYMLINK) {
    $candidate = Join-Path $env:NVM_SYMLINK 'node.exe'
    if (Test-Path -LiteralPath $candidate) { $node = $candidate }
}
if ($node) {
    $s = $shell.CreateShortcut($startupLnk)
    $s.TargetPath = $conhost
    $s.Arguments = '--headless "' + $node + '" "' + (Join-Path $dir 'daemon.mjs') + '"'
    $s.WorkingDirectory = $dir
    $s.Description = 'ZCode 底部速度栏常驻程序'
    $s.Save()
    Write-Output "已设置开机启动: $startupLnk"
} else {
    Write-Warning '没有找到 Node.js,未设置开机启动。'
}

# 3) 桌面上的「ZCode（速率栏）」
$s = $shell.CreateShortcut($barLnk)
$s.TargetPath = $conhost
$s.Arguments = '--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $dir 'launch.ps1') + '"'
$s.IconLocation = $zcode + ',0'
$s.WorkingDirectory = $dir
$s.Description = '重启 ZCode 并显示底部速度栏'
$s.Save()
Write-Output "已创建快捷方式: $barLnk"
