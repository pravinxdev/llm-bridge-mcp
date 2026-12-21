[CmdletBinding()]
param([string]$InstallPath = "D:\ai-connectors")

$ErrorActionPreference = "Stop"
$server = Join-Path $InstallPath "dist\src\codex-worker.js"
if (-not (Test-Path $server)) { throw "Codex worker is not built. Run .\install.ps1 or npm run build first." }
$pidPath = Join-Path $InstallPath "codex-worker.pid"
if (Test-Path $pidPath) {
  $existingPid = [int](Get-Content $pidPath -Raw)
  if (Get-Process -Id $existingPid -ErrorAction SilentlyContinue) {
    Write-Host "Codex worker is already running with PID $existingPid." -ForegroundColor Yellow
    exit 0
  }
  Remove-Item -LiteralPath $pidPath -Force
}
$node = (Get-Command node -ErrorAction Stop).Source
$process = Start-Process -FilePath $node -ArgumentList @($server) -WorkingDirectory $InstallPath -WindowStyle Hidden -PassThru
$process.Id | Set-Content -LiteralPath $pidPath -Encoding ASCII
Write-Host "Codex worker started with PID $($process.Id)." -ForegroundColor Green
