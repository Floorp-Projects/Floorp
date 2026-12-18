# SPDX-License-Identifier: MPL-2.0
param([Parameter(Mandatory=$true)][string]$Installation)
$ErrorActionPreference = "Stop"
if ($env:RUNNER_ENVIRONMENT -ne "github-hosted" -or $env:GITHUB_ACTIONS -ne "true") {
    throw "Requires a disposable Actions guest"
}
if (Get-NetFirewallProfile -PolicyStore ActiveStore | Where-Object { -not $_.Enabled }) {
    throw "Windows firewall is disabled"
}
$apps = @(Get-ChildItem -LiteralPath $Installation -Filter *.exe -File -Recurse)
if (-not $apps.Count) { throw "No guest executables" }
foreach ($app in $apps) {
    $ruleName = "FloorpQA-$([guid]::NewGuid())"
    $null = New-NetFirewallRule -Name $ruleName -DisplayName $ruleName -Direction Outbound -Action Block -Profile Any -Program $app.FullName -Enabled True
    $active = Get-NetFirewallRule -Name $ruleName -PolicyStore ActiveStore
    if ($active.Action -ne "Block" -or $active.Enabled -ne "True") { throw "Offline rule inactive" }
}
