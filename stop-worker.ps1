[CmdletBinding()]
param([string]$InstallPath = "D:\ai-connectors")

$ErrorActionPreference = "Stop"
$pidPath = Join-Path $InstallPath "codex-worker.pid"
if (-not (Test-Path $pidPath)) { Write-Host "Codex worker is not running."; exit 0 }
$workerPid = [int](Get-Content $pidPath -Raw)
$process = Get-Process -Id $workerPid -ErrorAction SilentlyContinue
if ($process) {
  Stop-Process -Id $workerPid -Force
  Write-Host "Codex worker stopped." -ForegroundColor Green
} else { Write-Host "Codex worker process was already stopped." -ForegroundColor Yellow }
Remove-Item -LiteralPath $pidPath -Force
