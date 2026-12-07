#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Windows 展台系统级加固：关闭任务管理器、锁定、快速用户切换、Win 热键和运行框。

.DESCRIPTION
  只改可撤销的注册表策略，不碰 Shell。更强的方案（真正没有任务栏/开始菜单/
  Alt+Tab）需要 Assigned Access 或 Shell Launcher，见 README。

  应用后需要重启或注销生效。撤销：

    powershell -ExecutionPolicy Bypass -File .\harden-kiosk.ps1 -Restore

  注意：Ctrl+Alt+Del 安全界面无法用普通策略屏蔽；彻底屏蔽需要 Windows
  Enterprise 的 Keyboard Filter。建议同时运行 touch-lockdown.ps1 关闭通知中心/小组件。
#>
[CmdletBinding()]
param(
  [switch]$Restore
)

$ErrorActionPreference = 'Stop'

$explorerKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\Explorer'
$systemKey   = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'

function Write-Step($message) {
  Write-Host ""
  Write-Host "==> $message" -ForegroundColor Cyan
}

function Set-Dword($path, $name, $value) {
  if (-not (Test-Path -LiteralPath $path)) {
    New-Item -Path $path -Force | Out-Null
  }
  New-ItemProperty -Path $path -Name $name -PropertyType DWord -Value $value -Force | Out-Null
}

function Remove-Value($path, $name) {
  if (Test-Path -LiteralPath $path) {
    Remove-ItemProperty -Path $path -Name $name -ErrorAction SilentlyContinue
  }
}

if ($Restore) {
  Write-Step '撤销 Windows 展台加固'
  Remove-Value $explorerKey 'NoWinKeys'
  Remove-Value $explorerKey 'NoRun'
  Remove-Value $explorerKey 'NoLogoff'
  Remove-Value $systemKey   'DisableTaskMgr'
  Remove-Value $systemKey   'DisableLockWorkstation'
  Remove-Value $systemKey   'HideFastUserSwitching'
  Write-Host '    已撤销。重启或注销后恢复。'
  return
}

Write-Step '关闭 Win 热键 / 运行框 / 注销入口'
Set-Dword $explorerKey 'NoWinKeys' 1
Set-Dword $explorerKey 'NoRun' 1
Set-Dword $explorerKey 'NoLogoff' 1
Write-Host '    NoWinKeys / NoRun / NoLogoff = 1'

Write-Step '关闭任务管理器 / 锁屏 / 快速用户切换'
Set-Dword $systemKey 'DisableTaskMgr' 1
Set-Dword $systemKey 'DisableLockWorkstation' 1
Set-Dword $systemKey 'HideFastUserSwitching' 1
Write-Host '    DisableTaskMgr / DisableLockWorkstation / HideFastUserSwitching = 1'

Write-Step '完成'
Write-Host '    重启或注销后生效。' -ForegroundColor Yellow
Write-Host ''
Write-Host '仍无法屏蔽的入口：' -ForegroundColor Yellow
Write-Host '    Ctrl+Alt+Del 安全界面、Alt+Tab、物理断电、外部键鼠/远程管理。'
Write-Host '    要彻底消失任务栏/开始菜单/Alt+Tab，请用 Assigned Access 或 Shell Launcher。'
Write-Host '    维护退出：管理面板「退出应用」，或在另一个管理员账户执行 -Restore。'
