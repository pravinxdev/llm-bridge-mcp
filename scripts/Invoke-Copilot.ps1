param(
    [Parameter(Mandatory=$true)]
    [string]$Task,

    [Parameter(Mandatory=$true)]
    [string]$ProjectPath,

    [ValidateRange(30, 200)]
    [int]$MaxAICredits = 30,

    [switch]$ReadOnly
)

$ErrorActionPreference = "Stop"

$BridgeRoot = "D:\ai-connectors"
$LogRoot = Join-Path $BridgeRoot "logs"

if (!(Test-Path $ProjectPath -PathType Container)) {
    throw "Project directory does not exist: $ProjectPath"
}

$ProjectPath = (Resolve-Path $ProjectPath).Path

if (!(Get-Command copilot -ErrorAction SilentlyContinue)) {
    throw "Copilot CLI not found."
}

git -C $ProjectPath rev-parse --show-toplevel 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw "Project must be a Git repository."
}

$GitStatus = git -C $ProjectPath status --short

if ($GitStatus -and !$ReadOnly) {
    throw "Project has uncommitted changes. Use a clean Git worktree before allowing writes."
}

$Timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
$LogFile = Join-Path $LogRoot "copilot-$Timestamp.log"

$FullPrompt = @"
You are the delegated coding worker for AGY.

TASK:
$Task

WORKING DIRECTORY:
$ProjectPath

RULES:
1. Work only on the assigned task.
2. Inspect relevant files first.
3. Preserve unrelated work.
4. Never expose credentials, tokens or secrets.
5. Do not commit, push, merge or modify Git history.
6. Report every file modified.
7. Do not claim tests passed unless executed.
8. Finish with changes, files inspected, tests and remaining issues.
"@

$AllowedTools = if ($ReadOnly) { "read" } else { "read,write" }

$CliArgs = @(
    "-p", $FullPrompt,
    "-s",
    "--output-format=text",
    "--max-ai-credits=$MaxAICredits",
    "--allow-tool=$AllowedTools",
    "--add-dir=$ProjectPath",
    "--assisted-approval"
)

Write-Host "`nStarting Copilot..." -ForegroundColor Cyan
Write-Host "Project: $ProjectPath"
Write-Host "Mode: $(if ($ReadOnly) {'READ ONLY'} else {'READ + WRITE'})"
Write-Host "AI credit soft limit: $MaxAICredits"
Write-Host "Log: $LogFile"

Push-Location $ProjectPath

try {
    & copilot @CliArgs 2>&1 | Tee-Object -FilePath $LogFile

    $ExitCode = $LASTEXITCODE

    if ($ExitCode -ne 0) {
        throw "Copilot failed with exit code $ExitCode. Check $LogFile"
    }

    Write-Host "`nCopilot task completed." -ForegroundColor Green
}
finally {
    Pop-Location
}
