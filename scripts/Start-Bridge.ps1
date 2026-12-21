# Windows startup wrapper for AGY-Copilot Bridge MCP server.
# IMPORTANT: All diagnostics must go to stderr, never stdout (reserved for MCP JSON-RPC).
$ErrorActionPreference = "Stop"

$BridgeRoot = Split-Path -Parent $PSScriptRoot
$EntryPoint = Join-Path $BridgeRoot "dist\src\server.js"

if (-not (Test-Path $EntryPoint)) {
    [Console]::Error.WriteLine("[agy-copilot-bridge] dist/src/server.js not found. Building...")
    Push-Location $BridgeRoot
    try {
        & npm run build 1>&2
        if ($LASTEXITCODE -ne 0) {
            throw "Build failed with exit code $LASTEXITCODE"
        }
    }
    finally {
        Pop-Location
    }
}

& node $EntryPoint
exit $LASTEXITCODE
