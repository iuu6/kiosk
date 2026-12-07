#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Windows 触屏展台锁定：关闭边缘滑动及其弹出来的系统面板。

.DESCRIPTION
  只处理触屏相关问题，不涉及触控板。做的事：

    1. Edge UI：AllowEdgeSwipe = 0（拦住旧版边缘手势）；
    2. 小组件（左滑）：AllowNewsAndInterests = 0，隐藏任务栏入口；
       可选 -RemoveWidgetsApp 卸载 Windows Web Experience 包；
    3. 通知中心（右滑）：DisableNotificationCenter = 1，关闭通知横幅；
    4. Windows Ink 工作区：关闭；
    5. 可选 -DisableTouchKeyboard 关闭桌面模式下触摸键盘自动弹出。

  注意：HKCU 下的策略只对「运行本脚本的当前用户」生效。展台用哪个账号登录，
  就用哪个账号运行本脚本（右键 PowerShell -> 以管理员身份运行）。

  应用后必须重启（不是只注销），Edge UI 策略才会重新加载。

.PARAMETER Restore
  撤销本脚本写入的所有策略。

.PARAMETER RemoveWidgetsApp
  额外卸载 Windows Web Experience 包（小组件本体）。Windows 更新可能重新安装。

.PARAMETER DisableTouchKeyboard
  关闭桌面模式下触摸键盘自动弹出。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\touch-lockdown.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\touch-lockdown.ps1 -Restore
#>
[CmdletBinding()]
param(
  [switch]$Restore,
  [switch]$RemoveWidgetsApp,
  [switch]$DisableTouchKeyboard
)

$ErrorActionPreference = 'Stop'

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

function Show-Version {
  $os = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
  Write-Host ("    {0} {1} (build {2})" -f $os.ProductName, $os.DisplayVersion, $os.CurrentBuild)
}

Write-Step '环境'
Show-Version
Write-Host ("    当前用户：{0}" -f ([System.Security.Principal.WindowsIdentity]::GetCurrent()).Name)

$edgeUi      = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\EdgeUI'
$edgeUiHkcu  = 'HKCU:\Software\Policies\Microsoft\Windows\EdgeUI'
$edgeDefault = 'HKLM:\SOFTWARE\Microsoft\PolicyManager\default\LockDown\AllowEdgeSwipe'
$widgets     = 'HKLM:\SOFTWARE\Policies\Microsoft\Dsh'
$notifHkcu   = 'HKCU:\Software\Policies\Microsoft\Windows\Explorer'
$notifHklm   = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Explorer'
$toastHkcu   = 'HKCU:\Software\Policies\Microsoft\Windows\CurrentVersion\PushNotifications'
$taskbarAdv  = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced'
$ink         = 'HKLM:\SOFTWARE\Policies\Microsoft\WindowsInkWorkspace'
$tabletTip   = 'HKCU:\Software\Microsoft\TabletTip\1.7'

if ($Restore) {
  Write-Step '撤销触屏锁定策略'
  Remove-Value $edgeUi       'AllowEdgeSwipe'
  Remove-Value $edgeUiHkcu   'AllowEdgeSwipe'
  Remove-Value $edgeDefault  'value'
  Remove-Value $widgets      'AllowNewsAndInterests'
  Remove-Value $notifHkcu  'DisableNotificationCenter'
  Remove-Value $notifHklm  'DisableNotificationCenter'
  Remove-Value $toastHkcu  'NoToastApplicationNotification'
  Remove-Value $taskbarAdv 'TaskbarDa'
  Remove-Value $ink        'AllowWindowsInkWorkspace'
  Remove-Value $tabletTip  'EnableDesktopModeAutoInvoke'
  Write-Host '    已撤销。重启后恢复 Windows 默认手势行为。'
  return
}

# ---------------------------------------------------------------------------
# 1. 边缘手势
# ---------------------------------------------------------------------------
Write-Step '关闭边缘滑动（Edge UI）'
# 与 Disable_screen_edge_Swipe_for_all_users.reg 的三处写入保持一致：
# 1) PolicyManager 默认值（设置界面读取）；2) 清掉 HKCU 覆盖；3) HKLM 实际策略。
Set-Dword $edgeDefault 'value' 0
Remove-Value $edgeUiHkcu 'AllowEdgeSwipe'
Set-Dword $edgeUi 'AllowEdgeSwipe' 0
Write-Host '    PolicyManager default / HKLM Policies AllowEdgeSwipe = 0，已清理 HKCU 覆盖'

# ---------------------------------------------------------------------------
# 2. 小组件（左滑目标）
# ---------------------------------------------------------------------------
Write-Step '关闭小组件（左滑面板）'
Set-Dword $widgets 'AllowNewsAndInterests' 0
Set-Dword $taskbarAdv 'TaskbarDa' 0
Write-Host '    AllowNewsAndInterests = 0，TaskbarDa = 0'

if ($RemoveWidgetsApp) {
  Write-Host '    卸载 Windows Web Experience 包…'
  $packages = Get-AppxPackage -AllUsers -Name '*WebExperience*' -ErrorAction SilentlyContinue
  if ($packages) {
    foreach ($pkg in $packages) {
      try {
        Remove-AppxPackage -Package $pkg.PackageFullName -AllUsers -ErrorAction Stop
        Write-Host ("    已卸载：{0}" -f $pkg.PackageFullName)
      } catch {
        Write-Warning ("    卸载失败（可能正在使用，重启后再执行一次）：{0}" -f $_.Exception.Message)
      }
    }
  } else {
    Write-Host '    未找到 WebExperience 包，跳过。'
  }
}

# ---------------------------------------------------------------------------
# 3. 通知中心（右滑目标）
# ---------------------------------------------------------------------------
Write-Step '关闭通知中心与通知横幅（右滑面板）'
Set-Dword $notifHkcu 'DisableNotificationCenter' 1
Set-Dword $notifHklm 'DisableNotificationCenter' 1
Set-Dword $toastHkcu 'NoToastApplicationNotification' 1
Write-Host '    DisableNotificationCenter = 1，NoToastApplicationNotification = 1'

# ---------------------------------------------------------------------------
# 4. Windows Ink 工作区
# ---------------------------------------------------------------------------
Write-Step '关闭 Windows Ink 工作区'
Set-Dword $ink 'AllowWindowsInkWorkspace' 0
Write-Host '    AllowWindowsInkWorkspace = 0'

# ---------------------------------------------------------------------------
# 5. 触摸键盘（可选）
# ---------------------------------------------------------------------------
if ($DisableTouchKeyboard) {
  Write-Step '关闭桌面模式触摸键盘自动弹出'
  Set-Dword $tabletTip 'EnableDesktopModeAutoInvoke' 0
  Write-Host '    EnableDesktopModeAutoInvoke = 0'
}

# ---------------------------------------------------------------------------
# 汇总
# ---------------------------------------------------------------------------
Write-Step '完成'
Write-Host '    必须重启后生效（注销不够，Edge UI 策略要重新加载）。' -ForegroundColor Yellow
Write-Host ''
Write-Host '重启后请逐项测试：'
Write-Host '    右滑 -> 通知中心应不再出现'
Write-Host '    左滑 -> 小组件应不再出现'
Write-Host '    下滑/上滑 -> 如果仍出现快捷设置或开始菜单，说明还剩系统 Shell 面板，'
Write-Host '                 需要改用 Shell Launcher / 自定义 Shell（见 README）。'
