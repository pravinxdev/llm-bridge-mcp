[CmdletBinding()]
param(
  [string]$InstallPath = "D:\ai-connectors",
  [string]$RepositoryUrl = "https://github.com/pravinxdev/llm-bridge-mcp.git",
  [string]$Branch = "feature-multi-agent-communication",
  [string[]]$Clients = @("antigravity", "codex", "claude"),
  [switch]$SkipCopilotCheck,
  [switch]$NoStartWorker
)

$ErrorActionPreference = "Stop"

function Write-Step([string]$Message) { Write-Host "`n==> $Message" -ForegroundColor Cyan }
function Require-Command([string]$Name) {
  $command = Get-Command $Name -ErrorAction SilentlyContinue
  if (-not $command) { throw "$Name was not found. Install it and run the installer again." }
  return $command.Source
}
function Invoke-Native([string]$Command, [string[]]$Arguments, [string]$WorkingDirectory) {
  Push-Location $WorkingDirectory
  try {
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Command failed with exit code $LASTEXITCODE." }
  } finally { Pop-Location }
}
function Save-Json([string]$Path, [object]$Value) {
  $parent = Split-Path -Parent $Path
  New-Item -ItemType Directory -Force -Path $parent | Out-Null
  $Value | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $Path -Encoding UTF8
}
function Get-BridgeServer([string]$Root) { return (Join-Path $Root "dist\src\server.js") }
function Get-BridgeEnv([string]$Root, [string]$CopilotPath) {
  return @{ AGY_COPILOT_BRIDGE_ROOT = $Root; COPILOT_CLI_PATH = $CopilotPath }
}

Write-Step "Checking prerequisites"
$git = Require-Command "git"
$node = Require-Command "node"
$npm = Require-Command "npm"
$nodePath = (Get-Command node).Source

if (-not (Test-Path (Join-Path $InstallPath "package.json"))) {
  Write-Step "Cloning the bridge"
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $InstallPath) | Out-Null
  Invoke-Native $git @("clone", "--branch", $Branch, "--single-branch", $RepositoryUrl, $InstallPath) (Split-Path -Parent $InstallPath)
} else {
  Write-Host "Using existing installation at $InstallPath" -ForegroundColor DarkGray
}

Write-Step "Installing dependencies and building"
Invoke-Native $npm @("install") $InstallPath
Invoke-Native $npm @("run", "build") $InstallPath

$copilotPath = $null
$copilotCandidates = @(
  $env:COPILOT_CLI_PATH,
  (Join-Path $env:LOCALAPPDATA "GitHubCopilotCLI\copilot.exe"),
  (Join-Path $HOME ".local\bin\copilot.exe"),
  (Join-Path $HOME ".local\bin\copilot")
) | Where-Object { $_ }
foreach ($candidate in $copilotCandidates) {
  if (Test-Path $candidate) { $copilotPath = (Resolve-Path $candidate).Path; break }
}
if (-not $copilotPath) {
  $where = Get-Command copilot -ErrorAction SilentlyContinue
  if ($where) { $copilotPath = $where.Source }
}
if (-not $copilotPath -and -not $SkipCopilotCheck) {
  Write-Warning "Copilot CLI was not found. Communication tools will work, but delegate_task needs Copilot later."
  $copilotPath = "copilot"
}
if (-not $copilotPath) { $copilotPath = "copilot" }

$serverPath = Get-BridgeServer $InstallPath
$envValues = Get-BridgeEnv $InstallPath $copilotPath
$mcpEntry = [ordered]@{
  command = $nodePath
  args = @($serverPath)
  env = $envValues
}

if ($Clients -contains "antigravity") {
  Write-Step "Configuring Antigravity"
  $agyPath = Join-Path $HOME ".gemini\config\mcp_config.json"
  $agy = if (Test-Path $agyPath) { Get-Content $agyPath -Raw | ConvertFrom-Json } else { [pscustomobject]@{} }
  if (-not $agy.PSObject.Properties["mcpServers"]) { $agy | Add-Member -NotePropertyName mcpServers -NotePropertyValue ([pscustomobject]@{}) }
  $agy.mcpServers | Add-Member -Force -NotePropertyName "multi-agent-bridge" -NotePropertyValue ([pscustomobject]$mcpEntry)
  Save-Json $agyPath $agy
  Write-Host "Antigravity config: $agyPath" -ForegroundColor Green
}

if ($Clients -contains "codex") {
  Write-Step "Configuring Codex"
  $codexDir = Join-Path $HOME ".codex"
  $codexPath = Join-Path $codexDir "config.toml"
  New-Item -ItemType Directory -Force -Path $codexDir | Out-Null
  $block = @"

# BEGIN multi-agent-bridge (managed by install.ps1)
[mcp_servers.multi_agent_bridge]
command = '$($nodePath.Replace("'", "''"))'
args = ['$($serverPath.Replace("'", "''"))']

[mcp_servers.multi_agent_bridge.env]
AGY_COPILOT_BRIDGE_ROOT = '$($InstallPath.Replace("'", "''"))'
COPILOT_CLI_PATH = '$($copilotPath.Replace("'", "''"))'
# END multi-agent-bridge
"@
  $existing = if (Test-Path $codexPath) { Get-Content $codexPath -Raw } else { "" }
  $existing = [regex]::Replace($existing, "(?s)\r?\n# BEGIN multi-agent-bridge.*?# END multi-agent-bridge\r?\n?", "")
  Set-Content -LiteralPath $codexPath -Value ($existing.TrimEnd() + $block) -Encoding UTF8
  Write-Host "Codex config: $codexPath" -ForegroundColor Green
}

if ($Clients -contains "claude") {
  Write-Step "Preparing Claude Code configuration"
  $claudeConfig = Join-Path $InstallPath "claude-mcp.json"
  Save-Json $claudeConfig @{ mcpServers = @{ "multi-agent-bridge" = $mcpEntry } }
  Write-Host "Claude config created: $claudeConfig" -ForegroundColor Green
  Write-Host "Start Claude Code with: claude --mcp-config `"$claudeConfig`"" -ForegroundColor Yellow
}

Write-Step "Creating local runtime directories"
foreach ($directory in @("agents", "messages", "tasks", "results", "logs", "workspaces")) {
  New-Item -ItemType Directory -Force -Path (Join-Path $InstallPath $directory) | Out-Null
}

if (-not $NoStartWorker -and $Clients -contains "codex") {
  Write-Step "Starting autonomous Codex worker"
  & (Join-Path $InstallPath "start-worker.ps1") -InstallPath $InstallPath
}

Write-Host "`nInstallation complete." -ForegroundColor Green
Write-Host "Restart the configured AI clients, then register them with agent_register." -ForegroundColor Yellow
Write-Host "Bridge: $serverPath"
