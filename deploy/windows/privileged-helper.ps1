#Requires -Version 5.1
<#
.SYNOPSIS
  KioskAdmin 高权限助手。

.DESCRIPTION
  由计划任务以最高权限按需运行。主程序把请求写到 <DataDir>\privileged\request.json，
  本脚本执行 netsh / 注册表修改后把结果写到 response.json 并退出。

  主程序本身以普通用户运行，不再整机提权。

.NOTES
  请求格式：{ id, action, payload }
  支持 action：network.apply / edge-swipe.set
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$DataDir
)

$ErrorActionPreference = 'Stop'

$requestDir  = Join-Path $DataDir 'privileged'
$requestFile = Join-Path $requestDir 'request.json'
$responseFile = Join-Path $requestDir 'response.json'

function Test-IPv4([string]$value) {
  if ([string]::IsNullOrWhiteSpace($value)) { return $false }
  $parts = $value.Split('.')
  if ($parts.Length -ne 4) { return $false }
  foreach ($part in $parts) {
    if ($part -notmatch '^(0|[1-9]\d{0,2})$') { return $false }
    if ([int]$part -gt 255) { return $false }
  }
  return $true
}

function Convert-PrefixToMask([int]$prefix) {
  if ($prefix -lt 0 -or $prefix -gt 32) { throw 'INVALID_PREFIX' }
  [int64]$value = 0
  for ($i = 0; $i -lt $prefix; $i++) {
    $value = $value -bor ([int64]1 -shl (31 - $i))
  }
  return ('{0}.{1}.{2}.{3}' -f `
    (($value -shr 24) -band 255), `
    (($value -shr 16) -band 255), `
    (($value -shr 8) -band 255), `
    ($value -band 255))
}

function Invoke-NetworkApply($payload) {
  if ($null -eq $payload) { throw 'INVALID_PAYLOAD' }

  $mode  = [string]$payload.mode
  $alias = [string]$payload.alias
  if ([string]::IsNullOrWhiteSpace($alias) -or $alias.Length -gt 128) {
    throw 'INVALID_INTERFACE'
  }

  if ($mode -eq 'dhcp') {
    & netsh.exe interface ipv4 set address "name=$alias" source=dhcp | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "NETSH_ADDRESS_FAILED ($LASTEXITCODE)" }
    & netsh.exe interface ipv4 set dnsservers "name=$alias" source=dhcp | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "NETSH_DNS_FAILED ($LASTEXITCODE)" }
    return [pscustomobject]@{ mode = 'dhcp'; interfaceName = $alias }
  }

  if ($mode -ne 'static') { throw 'INVALID_MODE' }

  $ip      = [string]$payload.ip
  $gateway = [string]$payload.gateway
  $prefix  = [int]$payload.prefix
  $dns1    = [string]$payload.dns1
  $dns2    = [string]$payload.dns2

  if (-not (Test-IPv4 $ip))      { throw 'INVALID_IP' }
  if (-not (Test-IPv4 $gateway)) { throw 'INVALID_GATEWAY' }
  if ($prefix -lt 8 -or $prefix -gt 30) { throw 'INVALID_PREFIX' }
  if ($dns1 -and -not (Test-IPv4 $dns1)) { throw 'INVALID_DNS1' }
  if ($dns2 -and -not (Test-IPv4 $dns2)) { throw 'INVALID_DNS2' }

  $mask = Convert-PrefixToMask $prefix
  & netsh.exe interface ipv4 set address "name=$alias" source=static `
    "address=$ip" "mask=$mask" "gateway=$gateway" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "NETSH_ADDRESS_FAILED ($LASTEXITCODE)" }

  if ($dns1) {
    & netsh.exe interface ipv4 set dnsservers "name=$alias" source=static `
      "address=$dns1" register=primary validate=no | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "NETSH_DNS_FAILED ($LASTEXITCODE)" }
    if ($dns2) {
      & netsh.exe interface ipv4 add dnsservers "name=$alias" `
        "address=$dns2" index=2 validate=no | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "NETSH_DNS_FAILED ($LASTEXITCODE)" }
    }
  }

  return [pscustomobject]@{
    mode = 'static'; interfaceName = $alias
    ip = $ip; prefix = $prefix; gateway = $gateway
  }
}

function Invoke-EdgeSwipe([bool]$disabled) {
  $policyKey  = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\EdgeUI'
  $defaultKey = 'HKLM:\SOFTWARE\Microsoft\PolicyManager\default\LockDown\AllowEdgeSwipe'
  $userKey    = 'HKCU:\Software\Policies\Microsoft\Windows\EdgeUI'

  if (-not (Test-Path -LiteralPath $policyKey)) {
    New-Item -Path $policyKey -Force | Out-Null
  }

  if ($disabled) {
    if (-not (Test-Path -LiteralPath $defaultKey)) {
      New-Item -Path $defaultKey -Force | Out-Null
    }
    New-ItemProperty -Path $defaultKey -Name 'value' -PropertyType DWord -Value 0 -Force | Out-Null
    New-ItemProperty -Path $policyKey -Name 'AllowEdgeSwipe' -PropertyType DWord -Value 0 -Force | Out-Null
  } else {
    New-ItemProperty -Path $defaultKey -Name 'value' -PropertyType DWord -Value 1 -Force | Out-Null
    Remove-ItemProperty -Path $policyKey -Name 'AllowEdgeSwipe' -ErrorAction SilentlyContinue | Out-Null
  }
  Remove-ItemProperty -Path $userKey -Name 'AllowEdgeSwipe' -ErrorAction SilentlyContinue | Out-Null

  return [pscustomobject]@{ disabled = $disabled }
}

function Write-Response($id, [bool]$ok, $result, [string]$error) {
  New-Item -ItemType Directory -Path $requestDir -Force | Out-Null
  $response = [pscustomobject]@{
    id = $id; ok = $ok; result = $result; error = $error
  }
  $json = $response | ConvertTo-Json -Depth 8 -Compress
  $tmp = "$responseFile.tmp"
  [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination $responseFile -Force
}

if (-not (Test-Path -LiteralPath $requestFile)) { exit 0 }

$id = ''
try {
  $request = Get-Content -LiteralPath $requestFile -Raw | ConvertFrom-Json
  $id = [string]$request.id
  if ([string]::IsNullOrWhiteSpace($id)) { throw 'INVALID_REQUEST_ID' }

  switch ([string]$request.action) {
    'network.apply' {
      $result = Invoke-NetworkApply $request.payload
    }
    'edge-swipe.set' {
      $result = Invoke-EdgeSwipe ([bool]$request.payload.disabled)
    }
    default {
      throw "UNKNOWN_ACTION: $($request.action)"
    }
  }

  Write-Response $id $true $result ''
} catch {
  Write-Response $id $false $null ($_.Exception.Message)
} finally {
  Remove-Item -LiteralPath $requestFile -Force -ErrorAction SilentlyContinue
}
