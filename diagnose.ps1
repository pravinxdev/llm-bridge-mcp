[CmdletBinding()]
param([string]$InstallPath = "D:\ai-connectors")

$ErrorActionPreference = "Continue"
$script:checks = @()
function Check([string]$Name, [bool]$Ok, [string]$Details) {
  $script:checks += [pscustomobject]@{ Check = $Name; Status = if ($Ok) { "OK" } else { "FAIL" }; Details = $Details }
}

$node = Get-Command node -ErrorAction SilentlyContinue
$git = Get-Command git -ErrorAction SilentlyContinue
Check "Node.js" ([bool]$node) ($(if ($node) { (& node --version) } else { "Not found" }))
Check "Git" ([bool]$git) ($(if ($git) { (& git --version) } else { "Not found" }))
Check "package.json" (Test-Path (Join-Path $InstallPath "package.json")) $InstallPath
Check "Built MCP server" (Test-Path (Join-Path $InstallPath "dist\src\server.js")) (Join-Path $InstallPath "dist\src\server.js")
Check "Copilot CLI" (([bool](Get-Command copilot -ErrorAction SilentlyContinue)) -or (Test-Path (Join-Path $env:LOCALAPPDATA "GitHubCopilotCLI\copilot.exe"))) "PATH or LOCALAPPDATA"
Check "Antigravity config" (Test-Path (Join-Path $HOME ".gemini\config\mcp_config.json")) (Join-Path $HOME ".gemini\config\mcp_config.json")
Check "Codex config" (Test-Path (Join-Path $HOME ".codex\config.toml")) (Join-Path $HOME ".codex\config.toml")
Check "Claude config" (Test-Path (Join-Path $InstallPath "claude-mcp.json")) (Join-Path $InstallPath "claude-mcp.json")
$workerPidPath = Join-Path $InstallPath "codex-worker.pid"
$workerPid = if (Test-Path $workerPidPath) { [int](Get-Content $workerPidPath -Raw) } else { 0 }
$workerProcess = if ($workerPid) { Get-Process -Id $workerPid -ErrorAction SilentlyContinue } else { $null }
Check "Codex worker" ([bool]$workerProcess) ($(if ($workerProcess) { "PID $workerPid" } else { "Not running" }))

$agentsPath = Join-Path $InstallPath "agents"
$messagesPath = Join-Path $InstallPath "messages"
$agentCount = if (Test-Path $agentsPath) { @(Get-ChildItem $agentsPath -Filter *.json).Count } else { 0 }
$messageCount = if (Test-Path $messagesPath) { @(Get-ChildItem $messagesPath -Filter *.json).Count } else { 0 }
Check "Agent registry" (Test-Path $agentsPath) "$agentCount registered agent file(s)"
Check "Message store" (Test-Path $messagesPath) "$messageCount message file(s)"

if (Test-Path (Join-Path $InstallPath ".git")) {
  Push-Location $InstallPath
  try { Check "Git working tree" ((git status --porcelain).Length -eq 0) ((git branch --show-current) + " / " + ((git status --porcelain | Measure-Object).Count) + " changed file(s)") } finally { Pop-Location }
}

$script:checks | Format-Table -AutoSize
if ($script:checks.Status -contains "FAIL") { exit 1 }
