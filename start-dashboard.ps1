[CmdletBinding()]
param([string]$InstallPath = "D:\ai-connectors", [int]$Port = 4242)

$ErrorActionPreference = "Stop"
$entry = Join-Path $InstallPath "dist\src\dashboard-server.js"
if (-not (Test-Path $entry)) { throw "Dashboard is not built. Run npm run build first." }
$node = (Get-Command node -ErrorAction Stop).Source
$process = Start-Process -FilePath $node -ArgumentList @($entry, "--port", "$Port") -WorkingDirectory $InstallPath -WindowStyle Hidden -PassThru
Write-Host "Dashboard started with PID $($process.Id): http://127.0.0.1:$Port" -ForegroundColor Green
