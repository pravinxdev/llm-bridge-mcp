# Multi-Agent Bridge — Architecture & Setup Guide

Local Model Context Protocol (MCP) server enabling **Antigravity, GitHub Copilot, Codex, Claude, and other MCP-capable AI clients** to communicate and coordinate work across Git repositories on Windows 11. GitHub Copilot remains the first execution adapter; the communication layer is provider-neutral.

## Architecture Overview

```text
Antigravity / Codex / Claude / Copilot [Any registered AI client]
        │  MCP over stdio (JSON-RPC; stderr-only diagnostics)
        ▼
Multi-Agent Bridge (D:\ai-connectors\dist\src\server.js)
  ├── config.ts          Bridge config & real Copilot CLI binary resolution
  ├── agent-bus.ts       Provider-neutral agent registry and durable message bus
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

### Agent communication

Every AI client connects to the same MCP server and registers a stable `agentId`. The bridge does not impersonate or invoke another AI client; it provides durable addressed messages that clients read by polling. This works with clients that support MCP tools, including future Claude integrations.

| Tool | Purpose |
| :--- | :--- |
| `agent_register` | Register an AI provider as `primary`, `subordinate`, or `peer`, with capabilities. |
| `agent_list` | List registered agents and their last-seen status. |
| `agent_send_message` | Send a task, result, question, answer, status, or broadcast message. |
| `agent_receive_messages` | Poll an agent's unacknowledged inbox. |
| `agent_ack_message` | Acknowledge a message after processing it. |
| `delegate_parallel_task` | Dispatch the same assignment to Copilot and the autonomous Codex worker in one call. |

Typical flow:

1. Each client calls `agent_register` once per bridge installation, for example `antigravity` as `primary`, and `copilot`, `codex`, or `claude` as `subordinate` or `peer`.
2. The primary sends a `task` message with `agent_send_message` and a clear `correlationId` when it is part of a larger workflow.
3. The receiving AI polls `agent_receive_messages`, performs work using its own capabilities, and acknowledges the message.
4. The worker sends a `result`, `question`, or `status` message back to the primary. The primary can answer with another message using `replyToMessageId`.

For parallel work, the primary can call `delegate_parallel_task` with both targets. It returns the Copilot `taskId` and Codex message ID; the primary then reviews Copilot with `get_task_result`/`get_task_diff` and receives Codex's result through `agent_receive_messages`.

For the built-in Copilot adapter, `delegate_task` accepts an optional `requesterAgentId`. When supplied, Copilot publishes a structured `result` message to that registered agent after the task finishes, while the existing `get_task_result` API remains available for full details.

The optional `codex-worker` process provides autonomous Codex execution. It polls tasks addressed to `codex`, starts `codex exec` with workspace-write sandboxing and Codex sub-agents enabled, sends a result or failure back to the sender, and acknowledges the task only after publishing the outcome. Start it with `start-worker.ps1` and stop it with `stop-worker.ps1`. This worker runs under the same Windows user permissions as Codex; it does not bypass Codex's sandbox.

Messages and agent registrations are stored as atomic JSON files under the bridge root's ignored `messages/` and `agents/` directories. They remain available until acknowledged, so a client restart does not silently lose work.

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

### Simple installation and maintenance

From PowerShell, the recommended personal-machine setup is:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
irm https://raw.githubusercontent.com/pravinxdev/llm-bridge-mcp/feature-multi-agent-communication/install.ps1 -OutFile $env:TEMP\install-multi-agent-bridge.ps1
& $env:TEMP\install-multi-agent-bridge.ps1
```

The installer checks Git and Node.js, clones the feature branch when needed, installs dependencies, builds the MCP server, detects the Copilot CLI, and configures selected clients. It supports `-Clients antigravity,codex,claude` or a subset such as `-Clients antigravity,codex`.

```powershell
.\install.ps1 -Clients antigravity,codex,claude
.\update.ps1
.\diagnose.ps1
.\start-worker.ps1
.\stop-worker.ps1
.\start-dashboard.ps1
.\uninstall.ps1                 # remove client configuration, keep files
.\uninstall.ps1 -RemoveFiles   # explicitly remove the installation and runtime data
```

The installer creates `claude-mcp.json` for Claude Code and prints the command needed to start Claude with it. Client configuration backups created by the uninstaller are stored in the Windows temporary directory.

```powershell
# Build TypeScript
npm --prefix D:\ai-connectors run build

# Unit tests (security + Git isolation)
npm --prefix D:\ai-connectors run test:unit

# End-to-end tests (MCP stdio + real Copilot CLI)
npm --prefix D:\ai-connectors run test:e2e
```

### Local monitoring dashboard

Build and start the local dashboard:

```powershell
npm run build
.\start-dashboard.ps1
```

Open `http://127.0.0.1:4242`. It shows registered agents, worker state, task progress, result summaries, errors, changed-file counts, and the agent message timeline. The dashboard is bound to localhost and reads the bridge's local JSON state; it does not expose private chain-of-thought.
