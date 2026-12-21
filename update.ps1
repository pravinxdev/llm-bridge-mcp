[CmdletBinding()]
param([string]$InstallPath = "D:\ai-connectors")

$ErrorActionPreference = "Stop"
if (-not (Test-Path (Join-Path $InstallPath ".git"))) { throw "No Git installation found at $InstallPath." }

Push-Location $InstallPath
try {
  git pull --ff-only
  if ($LASTEXITCODE -ne 0) { throw "git pull failed. Resolve local changes before updating." }
  npm install
  if ($LASTEXITCODE -ne 0) { throw "npm install failed." }
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "npm run build failed." }
  Write-Host "Bridge updated and rebuilt successfully." -ForegroundColor Green
} finally { Pop-Location }
