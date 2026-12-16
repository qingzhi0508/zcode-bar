# 总安装入口(仅 Windows):依次安装两个同级的组件。可重复运行。
#   zcode/   ZCode 桌面版的底部速度栏(画在窗口内部,右侧输入框下方)
#   claude/  Claude 桌面版的底部速度栏(悬浮条)
# 用法: powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 [-Restore] [-SkipZCode] [-SkipClaude]
#   -Restore:    撤销两个安装脚本做过的修改
#   -SkipZCode:  不安装 ZCode 的速度栏(与 -Restore 一起用时表示只撤销 ZCode 以外的部分)
#   -SkipClaude: 不安装 Claude 的悬浮条
#                例:只撤销 Claude 的悬浮条,用 -Restore -SkipZCode
param([switch]$Restore, [switch]$SkipZCode, [switch]$SkipClaude)

$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$components = @(
    @{ Name = 'zcode'; Skip = $SkipZCode },
    @{ Name = 'claude'; Skip = $SkipClaude }
)
foreach ($component in $components) {
    if ($component.Skip) { continue }
    Write-Output ('== ' + $component.Name + ' ==')
    $script = Join-Path $dir (Join-Path $component.Name 'install.ps1')
    $arguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$script`"")
    if ($Restore) { $arguments += '-Restore' }
    & powershell.exe @arguments
    if ($LASTEXITCODE -ne 0) { throw ('安装 ' + $component.Name + ' 失败') }
}
