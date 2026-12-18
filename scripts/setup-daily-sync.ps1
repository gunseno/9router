param(
  [ValidateSet("Install", "Uninstall", "Status")]
  [string]$Action = "Install",
  [string]$Time = "03:30"
)

$ErrorActionPreference = "Stop"
$taskName = "9Router-Local-Sync-Update"
$scriptPath = (Resolve-Path (Join-Path $PSScriptRoot "local-sync-update.ps1")).Path

if ($Action -eq "Status") {
  schtasks /Query /TN $taskName /V /FO LIST
  exit $LASTEXITCODE
}

if ($Action -eq "Uninstall") {
  schtasks /Delete /TN $taskName /F
  exit $LASTEXITCODE
}

$taskCmd = "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$scriptPath`""
schtasks /Create /TN $taskName /TR $taskCmd /SC DAILY /ST $Time /F
if ($LASTEXITCODE -ne 0) {
  throw "Failed to register scheduled task '$taskName'"
}

Write-Host "Scheduled Task '$taskName' registered (daily at $Time)."
Write-Host "Command: $taskCmd"
