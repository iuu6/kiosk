#Requires -RunAsAdministrator
<#
.SYNOPSIS
  KioskAdmin Windows 展台部署脚本。

.DESCRIPTION
  一次完成：
    1. 写入 %APPDATA%\kiosk-admin\kiosk.json：服务器地址 / 全屏 / 系统动作；
    2. 注册登录自启计划任务（标准用户），并安装按需运行的高权限助手任务
       （网络/注册表写操作走助手，主程序不再整机提权）；
    3. 关闭 Windows 屏幕边缘滑动手势（右侧通知中心、左侧任务视图等）。

  参数：
    -ServerUrl    展台要加载的服务器页面，留空则用本地时钟页；
    -AppPath      KioskAdmin.exe 路径，默认自动在 Program Files 下查找；
    -SafeMode     模拟模式（仅演练用；不加则真实重启/关机/改网络）；
    -DataDir      配置与审计日志目录，默认 %APPDATA%\kiosk-admin；
    -NoAutoStart  不注册开机自启；
    -KeepEdgeSwipe 不修改边缘手势策略；
    -HardenHotkeys 额外禁用 Win 键热键（Win+D、Win+Tab 等）。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\setup-kiosk.ps1 -ServerUrl "https://exhibition.example.com"

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\setup-kiosk.ps1 -DataDir "D:\KioskData" -SafeMode
#>
[CmdletBinding()]
param(
  [string]$ServerUrl = '',
  [string]$AppPath = '',
  [switch]$SafeMode,
  [string]$DataDir = '',
  [switch]$NoAutoStart,
  [switch]$KeepEdgeSwipe,
  [switch]$HardenHotkeys
)

$ErrorActionPreference = 'Stop'

function Write-Step($message) {
  Write-Host ""
  Write-Host "==> $message" -ForegroundColor Cyan
}

function Set-Prop($obj, $name, $value) {
  if ($obj.PSObject.Properties[$name]) {
    $obj.$name = $value
  } else {
    $obj | Add-Member -NotePropertyName $name -NotePropertyValue $value
  }
}

# ---------------------------------------------------------------------------
# 1. 定位程序
# ---------------------------------------------------------------------------
Write-Step '定位 KioskAdmin.exe'

if (-not $AppPath) {
  $candidates = @(
    (Join-Path $env:ProgramFiles 'KioskAdmin\KioskAdmin.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'KioskAdmin\KioskAdmin.exe')
  )
  $AppPath = $candidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
}
if (-not $AppPath -or -not (Test-Path -LiteralPath $AppPath)) {
  throw '找不到 KioskAdmin.exe，请用 -AppPath 指定完整路径。'
}
Write-Host "    $AppPath"

# ---------------------------------------------------------------------------
# 2. 写配置（保留已有 PIN / 审计相关字段）
# ---------------------------------------------------------------------------
Write-Step '写入 kiosk.json'

if (-not $DataDir) {
  $DataDir = Join-Path $env:APPDATA 'kiosk-admin'
}
$cfgPath = Join-Path $DataDir 'kiosk.json'
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

$cfg = $null
if (Test-Path -LiteralPath $cfgPath) {
  $raw = Get-Content -LiteralPath $cfgPath -Raw
  if ($raw -and $raw.Trim()) {
    $cfg = $raw | ConvertFrom-Json
  }
}
if ($null -eq $cfg) { $cfg = [pscustomobject]@{} }

Set-Prop $cfg 'serverUrl' $ServerUrl
Set-Prop $cfg 'kioskMode' $true

$systemCfg = $null
if ($cfg.PSObject.Properties['system'] -and $null -ne $cfg.system) {
  $systemCfg = $cfg.system
} else {
  $systemCfg = [pscustomobject]@{}
  Set-Prop $cfg 'system' $systemCfg
}
Set-Prop $systemCfg 'allowSystemActions' (-not $SafeMode.IsPresent)
# 主程序以普通用户运行，网络/注册表写操作通过该计划任务以最高权限执行。
Set-Prop $systemCfg 'privilegedHelperTask' 'KioskAdminPrivileged'

# 清理旧版 demo 字段
if ($cfg.PSObject.Properties['demo']) {
  $cfg.PSObject.Properties.Remove('demo')
}

# 必须输出无 BOM 的 UTF-8，否则 Node 侧 JSON.parse 会被 BOM 卡住。
$json = $cfg | ConvertTo-Json -Depth 10
[System.IO.File]::WriteAllText($cfgPath, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
Write-Host "    $cfgPath"

# ---------------------------------------------------------------------------
# 3. 开机自启（普通权限）+ 高权限助手任务
# ---------------------------------------------------------------------------
$identity = ([System.Security.Principal.WindowsIdentity]::GetCurrent()).Name
$helperTaskName = 'KioskAdminPrivileged'
$helperDir = Join-Path $env:ProgramData 'KioskAdmin'
$helperScriptSource = Join-Path $PSScriptRoot 'privileged-helper.ps1'

Write-Step '安装高权限助手任务'
if (-not (Test-Path -LiteralPath $helperScriptSource)) {
  throw "找不到 privileged-helper.ps1：$helperScriptSource"
}
New-Item -ItemType Directory -Path $helperDir -Force | Out-Null
$helperScript = Join-Path $helperDir 'privileged-helper.ps1'
Copy-Item -LiteralPath $helperScriptSource -Destination $helperScript -Force

Unregister-ScheduledTask -TaskName $helperTaskName -Confirm:$false -ErrorAction SilentlyContinue
$helperAction = New-ScheduledTaskAction `
  -Execute 'powershell.exe' `
  -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$helperScript`" -DataDir `"$DataDir`""
$helperSettings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit (New-TimeSpan -Minutes 5) `
  -MultipleInstances IgnoreNew
$helperPrincipal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Highest

Register-ScheduledTask `
  -TaskName $helperTaskName `
  -Action $helperAction `
  -Settings $helperSettings `
  -Principal $helperPrincipal `
  -Description 'KioskAdmin 网络/注册表高权限助手（按需运行）' | Out-Null
Write-Host "    任务：$helperTaskName（按需以最高权限运行 $helperScript）"

if (-not $NoAutoStart) {
  Write-Step '注册登录自启计划任务'

  $taskName = 'KioskAdmin'

  Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue

  $appArgs = '--kiosk'
  if ($SafeMode) { $appArgs += ' --safe-mode' }
  if ($DataDir) { $appArgs += " --data-dir=`"$DataDir`"" }
  $action = New-ScheduledTaskAction -Execute $AppPath -Argument $appArgs
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity
  $settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)
  # 展台主程序以普通用户运行；只有上面的助手任务提权。
  $principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited

  Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Principal $principal `
    -Description 'KioskAdmin 展台自启（标准用户）' | Out-Null

  Write-Host "    任务：$taskName（登录后以标准用户运行 $AppPath $appArgs）"
}

# ---------------------------------------------------------------------------
# 4. 关闭屏幕边缘滑动手势
# ---------------------------------------------------------------------------
if (-not $KeepEdgeSwipe) {
  Write-Step '关闭 Windows 边缘滑动手势（Edge UI）'

  $edgeUiKey = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\EdgeUI'
  New-Item -Path $edgeUiKey -Force | Out-Null
  New-ItemProperty -Path $edgeUiKey -Name 'AllowEdgeSwipe' -PropertyType DWord -Value 0 -Force | Out-Null
  Write-Host '    HKLM\SOFTWARE\Policies\Microsoft\Windows\EdgeUI\AllowEdgeSwipe = 0'
  Write-Host '    重启或注销后生效。'
}

if ($HardenHotkeys) {
  Write-Step '禁用 Win 键热键'

  $explorerKey = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\Explorer'
  New-Item -Path $explorerKey -Force | Out-Null
  New-ItemProperty -Path $explorerKey -Name 'NoWinKeys' -PropertyType DWord -Value 1 -Force | Out-Null
  Write-Host '    HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\Explorer\NoWinKeys = 1'
}

# ---------------------------------------------------------------------------
# 5. 汇总
# ---------------------------------------------------------------------------
Write-Step '完成'
Write-Host "    服务器地址 : $(if ($ServerUrl) { $ServerUrl } else { '（空，使用本地时钟页）' })"
Write-Host "    系统动作   : $(if ($SafeMode) { '模拟（安全模式）' } else { '真实执行（标准模式）' })"
Write-Host "    配置目录   : $DataDir"
Write-Host '    全屏 kiosk : 是'
if (-not $NoAutoStart) { Write-Host '    开机自启   : 是（计划任务 KioskAdmin，标准用户）' }
Write-Host '    提权助手   : 是（计划任务 KioskAdminPrivileged，按需运行）'
if (-not $KeepEdgeSwipe) { Write-Host '    边缘手势   : 已关闭（需重启/注销生效）' }

Write-Host ""
Write-Host '维护入口：公共页右下角 3 秒内连续点 5 次，默认 PIN 246810（首次登录后请立即修改）。' -ForegroundColor Yellow
if (-not $SafeMode) {
  Write-Host '注意：标准模式会真实重启/关机/修改网络；正式使用前请确认现场可接受这些操作。' -ForegroundColor Yellow
}
