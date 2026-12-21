[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$InstallPath = "D:\ai-connectors",
  [switch]$RemoveFiles
)

$ErrorActionPreference = "Stop"
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backupDir = Join-Path $env:TEMP "multi-agent-bridge-backup-$stamp"
New-Item -ItemType Directory -Force -Path $backupDir | Out-Null

function Save-Backup([string]$Path) {
  if (Test-Path $Path) { Copy-Item -LiteralPath $Path -Destination (Join-Path $backupDir ([IO.Path]::GetFileName($Path))) -Force }
}
function Remove-AgyEntry([string]$Path) {
  if (-not (Test-Path $Path)) { return }
  Save-Backup $Path
  $config = Get-Content $Path -Raw | ConvertFrom-Json
  if ($config.mcpServers -and $config.mcpServers.PSObject.Properties["multi-agent-bridge"]) {
    $config.mcpServers.PSObject.Properties.Remove("multi-agent-bridge")
    $config | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $Path -Encoding UTF8
  }
}

Remove-AgyEntry (Join-Path $HOME ".gemini\config\mcp_config.json")
$codexPath = Join-Path $HOME ".codex\config.toml"
if (Test-Path $codexPath) {
  Save-Backup $codexPath
  $text = Get-Content $codexPath -Raw
  $text = [regex]::Replace($text, "(?s)\r?\n# BEGIN multi-agent-bridge.*?# END multi-agent-bridge\r?\n?", "")
  Set-Content -LiteralPath $codexPath -Value $text.TrimEnd() -Encoding UTF8
}

$claudeConfig = Join-Path $InstallPath "claude-mcp.json"
if (Test-Path $claudeConfig) { Save-Backup $claudeConfig; Remove-Item -LiteralPath $claudeConfig -Force }

Write-Host "Client configuration removed. Backups are in $backupDir" -ForegroundColor Green
if ($RemoveFiles) {
  if (-not $PSCmdlet.ShouldProcess($InstallPath, "delete the bridge installation")) { return }
  $resolvedInstallPath = (Resolve-Path $InstallPath).Path
  $rootPath = [IO.Path]::GetPathRoot($resolvedInstallPath)
  if ($resolvedInstallPath.TrimEnd('\') -eq $rootPath.TrimEnd('\')) { throw "Refusing to remove a drive root." }
  Remove-Item -LiteralPath $InstallPath -Recurse -Force
  Write-Host "Bridge files removed. Runtime data was included in that directory." -ForegroundColor Yellow
} else {
  Write-Host "Bridge files were kept. Use -RemoveFiles only when you explicitly want to delete them." -ForegroundColor Yellow
}
