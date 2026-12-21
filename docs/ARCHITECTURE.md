# AGY-Copilot Bridge v1.0 — Architecture & Setup Guide

Local Model Context Protocol (MCP) server enabling **Antigravity (AGY)** to autonomously orchestrate **GitHub Copilot CLI** as a secondary coding agent across Git repositories on Windows 11.

## Architecture Overview

```text
Antigravity (AGY) [Primary Orchestrator]
        │  MCP over stdio (JSON-RPC; stderr-only diagnostics)
        ▼
AGY-Copilot Bridge (D:\ai-connectors\dist\src\server.js)
  ├── config.ts          Bridge config & real Copilot CLI binary resolution
  ├── security.ts        Secret redaction, path validation, shell classifier
  ├── logger.ts          Stderr-only + redacted file logging
  ├── store.ts           Atomic task/result/usage/audit persistence & dedup
  ├── git-workspace.ts   Isolated snapshot Git repo management & unified diff
  ├── copilot-runner.ts  @microsoft/copilot-sdk v2 client/sessions + CLI fallback
  └── tools.ts           8 MCP tools with Zod schema validation
        │  @microsoft/copilot-sdk JSON-RPC over stdio (protocol v4)
        ▼
GitHub Copilot CLI (C:\Users\Pravin\AppData\Local\GitHubCopilotCLI\copilot.exe)
```

### Why explicit `copilotCliPath` resolution?
On Windows machines with VS Code installed, `where.exe copilot` may return VS Code's `copilot-shim\copilot.exe` before the real standalone GitHub Copilot CLI binary. `resolveCopilotCliPath()` checks:
1. `COPILOT_CLI_PATH` environment variable
2. `config/bridge.config.json` -> `copilotCliPath`
3. `%LOCALAPPDATA%\GitHubCopilotCLI\copilot.exe`
4. `~/.local/bin/copilot(.exe)`
5. `PATH` entries (verifying each candidate responds to `--version`)

## MCP Tools

| Tool | Purpose |
| :--- | :--- |
| `copilot_health` | Check CLI installation, auth status, SDK protocol version, active tasks, and usage summary. |
| `delegate_task` | Snapshot target Git repo into an isolated workspace, start Copilot, and return a `taskId` (supports optional `waitForCompletion`). |
| `get_task_status` | Poll progress, phase, streaming preview, tool call count, session ID, and AI credit usage. |
| `get_task_result` | Retrieve Copilot's final response, changed files, test outcomes, permission audit rejections, usage, and errors. |
| `send_followup` | Send AGY's code review feedback to the same persistent Copilot session (max 3 review attempts by default). |
| `get_task_diff` | Return `git status --short`, `--stat`, changed files, and unified diff (including new untracked files). |
| `cancel_task` | Safely abort an active SDK session turn (or terminate the fallback CLI process tree via `taskkill /T /F`). |
| `cleanup_workspace` | Remove a completed/failed/cancelled task's isolated workspace under `D:\ai-connectors\workspaces` (requires `approved: true`). |

## Automatic Isolated Git Workspace Management

For every task, the bridge creates a completely isolated snapshot repository at `D:\ai-connectors\workspaces\<taskId>`:
- Lists tracked and non-ignored untracked files via `git ls-files --cached --others --exclude-standard -z` (automatically honoring `.gitignore`).
- Preserves approved modified and untracked user changes.
- Excludes `.env`, `.env.*` (allowing `.env.example`/`.env.sample`/`.env.template`), private keys (`*.pem`, `*.key`, `id_rsa*`, etc.), credential files, symlinks escaping the repo, and files larger than `maxFileSizeBytesForSnapshot`.
- Initializes a fresh local Git repository with **no remotes** and commits a baseline snapshot so `git diff` is exact and `git push` is structurally impossible.
- Never modifies the original repository's working tree, index, branches, stashes, or `.git/` directory.
- Never auto-commits, pushes, merges, or deploys.

## Security Model

- **No `--allow-all` / `approveAll`**: Custom `onPermissionRequest` handler evaluates every read, write, shell, URL, MCP, and extension request.
- **Mode enforcement**:
  - `read_only`: reads inside workspace only; writes and non-read shell commands rejected.
  - `write`: reads and writes inside workspace (excluding `.git/` and secret files); test/build shell commands rejected.
  - `write_with_tests`: reads/writes inside workspace + allowlisted test/build/read-only shell commands.
- **Compound command inspection**: Shell commands are split on `;`, `&&`, `||`, `|`, and newlines; any dangerous segment (Git mutations, recursive deletion, publish/deploy, privilege escalation, env/secret reads, download-and-execute) blocks the entire command unless explicitly approved.
- **Secret redaction**: All logs, task records, diffs, errors, and responses are redacted for GitHub tokens, API keys, AWS keys, Bearer tokens, Basic auth, URL credentials, PEM blocks, and secret key/value assignments.
- **MCP stdio integrity**: All diagnostics write strictly to `stderr`. `console.log/info/warn/debug` are redirected to `stderr` at startup.

## Autonomous Review Loop & Task Routing

### Task routing
- **Keep in AGY**: architecture, complex business logic, critical security decisions, final integration, final code review.
- **Delegate to Copilot**: unit tests, documentation, boilerplate, independent modules, small bug fixes, refactoring, repetitive coding tasks.
- Do not delegate trivial edits unnecessarily.

### Autonomous loop
1. AGY analyzes the user request.
2. AGY decides whether Copilot is suitable.
3. AGY calls `delegate_task` with a clear specification and mode.
4. Copilot executes inside the isolated snapshot workspace.
5. AGY retrieves output via `get_task_result` and `get_task_diff`.
6. AGY reviews correctness, security, and coding standards.
7. If issues exist, AGY calls `send_followup` to fix them in the same persistent session (default cap: **3 review attempts**).
8. After 3 failed attempts, the bridge sets `escalateToUser: true` and blocks further automated retries so AGY escalates to the user.
9. AGY verifies tests, integrates approved changes, reports completion, and calls `cleanup_workspace` with `approved: true`.

## Usage Management & Honest Limits

- Tracks **estimated credits** (pre-flight heuristic) and **actual credits** (`totalNanoAiu / 1e9` from SDK `assistant.usage` / `session.shutdown` events, or CLI `--usage-output-file`) separately.
- Persists session IDs, token counts, models used, and per-turn credit deltas under `D:\ai-connectors\tasks\` and `D:\ai-connectors\results\`.
- Enforces configurable per-task credit ceilings (`defaultMaxAiCredits: 30`, max `200`) as **soft caps** (checked after each model response; aborts the active turn if reached).
- Avoids duplicate calls within `duplicateWindowSeconds` (`120`s) by hashing `(repoRoot, mode, prompt)`.
- **Note on monthly hard limits**: Monthly account-wide hard spending limits are managed by GitHub Copilot billing settings, not enforced by this local bridge.

## Antigravity Global Configuration

Registered in `%USERPROFILE%\.gemini\config\mcp_config.json`:

```json
{
  "mcpServers": {
    "agy-copilot-bridge": {
      "command": "C:\\nvm4w\\nodejs\\node.exe",
      "args": ["D:\\ai-connectors\\dist\\src\\server.js"],
      "env": {
        "AGY_COPILOT_BRIDGE_ROOT": "D:\\ai-connectors",
        "COPILOT_CLI_PATH": "C:\\Users\\Pravin\\AppData\\Local\\GitHubCopilotCLI\\copilot.exe"
      },
      "timeoutSeconds": 300,
      "tools": {
        "delegate_task": { "timeoutSeconds": 600, "background": "off" },
        "send_followup": { "timeoutSeconds": 600, "background": "off" }
      }
    }
  }
}
```

Restart Antigravity CLI/IDE after updating `mcp_config.json` so it connects to the server and loads all 8 tools.

## Commands

```powershell
# Build TypeScript
npm --prefix D:\ai-connectors run build

# Unit tests (security + Git isolation)
npm --prefix D:\ai-connectors run test:unit

# End-to-end tests (MCP stdio + real Copilot CLI)
npm --prefix D:\ai-connectors run test:e2e
```
