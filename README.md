# Multi-Agent LLM Bridge

Local MCP infrastructure for coordinating multiple AI coding agents on Windows.

The bridge lets a primary agent such as Antigravity assign work to GitHub Copilot and Codex, receive results, exchange questions and status updates, and monitor activity through a local dashboard.

## What it does

```text
                    ┌──────────────────────┐
                    │ Antigravity          │
                    │ Primary orchestrator │
                    └──────────┬───────────┘
                               │ MCP + message bus
             ┌─────────────────┼─────────────────┐
             ▼                 ▼                 ▼
      ┌────────────┐    ┌────────────┐    ┌────────────┐
      │ Copilot   │    │ Codex      │    │ Claude     │
      │ adapter   │    │ worker     │    │ MCP client │
      └────────────┘    └────────────┘    └────────────┘
```

- Antigravity can delegate work to Copilot and Codex in parallel.
- Copilot runs through the existing Copilot SDK/CLI adapter in an isolated workspace.
- Codex runs through an autonomous local worker that polls tasks and executes `codex exec`.
- Agents can send tasks, results, questions, answers, and status messages to one another.
- A local dashboard displays agents, tasks, messages, worker state, results, and activity.
- Claude and other MCP-capable clients can join later without changing the message protocol.

The bridge coordinates agents; it does not expose private chain-of-thought. The dashboard shows safe summaries, outputs, task states, errors, diffs, and message content.

## Requirements

- Windows 10/11
- Git
- Node.js 20 or newer
- GitHub Copilot CLI, authenticated if Copilot tasks are required
- Codex CLI, authenticated if autonomous Codex tasks are required
- MCP-capable client such as Antigravity, Codex, or Claude Code

## Quick installation

From PowerShell:

```powershell
Set-ExecutionPolicy -Scope Process Bypass
irm https://raw.githubusercontent.com/pravinxdev/llm-bridge-mcp/feature-multi-agent-communication/install.ps1 -OutFile $env:TEMP\install-bridge.ps1
& $env:TEMP\install-bridge.ps1
```

The installer:

1. Checks Git and Node.js.
2. Clones or updates the bridge.
3. Installs dependencies and builds the TypeScript code.
4. Detects the Copilot and Codex CLIs.
5. Configures Antigravity and Codex.
6. Creates a Claude MCP configuration file.
7. Starts the autonomous Codex worker by default.

To configure selected clients:

```powershell
.\install.ps1 -Clients antigravity,codex
.\install.ps1 -Clients antigravity,codex,claude
```

To build without starting the Codex worker:

```powershell
.\install.ps1 -NoStartWorker
```

## Manual development setup

```powershell
cd D:\ai-connectors
npm install
npm run build
```

Run validation:

```powershell
npm run test:unit
```

The MCP server entry point is:

```text
D:\ai-connectors\dist\src\server.js
```

MCP clients should launch this entry point over stdio. You normally do not run the MCP server manually in a terminal.

## Antigravity setup

The installer updates:

```text
%USERPROFILE%\.gemini\config\mcp_config.json
```

If configuring manually, add a server similar to:

```json
{
  "mcpServers": {
    "multi-agent-bridge": {
      "command": "C:\\nvm4w\\nodejs\\node.exe",
      "args": ["D:\\ai-connectors\\dist\\src\\server.js"],
      "env": {
        "AGY_COPILOT_BRIDGE_ROOT": "D:\\ai-connectors",
        "COPILOT_CLI_PATH": "C:\\Users\\Pravin\\AppData\\Local\\GitHubCopilotCLI\\copilot.exe"
      },
      "timeoutSeconds": 300
    }
  }
}
```

Restart Antigravity after changing the configuration.

Register Antigravity with the bridge:

```json
{
  "agentId": "antigravity",
  "displayName": "Antigravity",
  "provider": "antigravity",
  "role": "primary",
  "capabilities": ["planning", "architecture", "review", "coordination"]
}
```

Call `agent_list` to confirm the registration.

## Codex setup

The installer updates:

```text
%USERPROFILE%\.codex\config.toml
```

The autonomous worker is started with:

```powershell
.\start-worker.ps1
```

Stop it with:

```powershell
.\stop-worker.ps1
```

The worker:

- Polls tasks addressed to the `codex` agent.
- Starts Codex non-interactively.
- Uses the Codex `workspace-write` or `read-only` sandbox according to the task.
- Enables Codex sub-agent support.
- Sends a result or failure message back to the requesting agent.
- Acknowledges a task only after publishing its outcome.

The worker runs under the same Windows user permissions as Codex. It does not bypass the Codex sandbox.

## Claude setup

The installer creates:

```text
D:\ai-connectors\claude-mcp.json
```

Start Claude Code with:

```powershell
claude --mcp-config "D:\ai-connectors\claude-mcp.json"
```

Claude can register itself with:

```json
{
  "agentId": "claude",
  "displayName": "Claude",
  "provider": "claude",
  "role": "subordinate",
  "capabilities": ["coding", "analysis", "documentation", "review"]
}
```

Claude is optional. The current primary workflow uses Antigravity, Copilot, and Codex.

## Dashboard

Start the local dashboard:

```powershell
npm run build
.\start-dashboard.ps1
```

Open:

```text
http://127.0.0.1:4242
```

The dashboard contains separate views for:

- Overview
- Agents
- Task assignments
- Communications
- Activity timeline

It displays:

- Agent roles, capabilities, status, and last-seen times
- Active, completed, failed, and cancelled tasks
- Task engine, execution mode, changed-file counts, and summaries
- Message direction, type, acknowledgement state, and content
- Codex worker health and process ID
- Task detail output, errors, warnings, turns, and usage information

The dashboard is bound to localhost and reads local bridge state. It is intended for one trusted user on one machine.

## Agent communication

Every participating AI uses a stable `agentId`.

### Register an agent

Use `agent_register`:

```json
{
  "agentId": "codex",
  "displayName": "Codex",
  "provider": "codex",
  "role": "subordinate",
  "capabilities": ["coding", "analysis", "review"]
}
```

### List agents

Use:

```text
agent_list
```

### Send a message

Use `agent_send_message`:

```json
{
  "fromAgentId": "antigravity",
  "toAgentId": "codex",
  "kind": "task",
  "priority": "normal",
  "subject": "Review API error handling",
  "content": "Inspect the API error handling and report improvement suggestions.",
  "correlationId": "api-review-001"
}
```

Supported message kinds:

```text
task · result · question · answer · status · broadcast
```

### Receive and acknowledge messages

Use:

```text
agent_receive_messages
agent_ack_message
```

Messages remain available until acknowledged. This prevents a client restart from silently losing work.

## Assigning work

### Assign to Copilot

Use `delegate_task`:

```json
{
  "projectPath": "D:\\path\\to\\project",
  "taskDescription": "Add unit tests for the authentication module.",
  "executionMode": "write_with_tests",
  "priority": "normal",
  "waitForCompletion": false,
  "requesterAgentId": "antigravity"
}
```

Review Copilot with:

```text
get_task_status
get_task_result
get_task_diff
send_followup
```

Copilot tasks use isolated Git snapshot workspaces and do not modify the original repository directly.

### Assign to Codex

The autonomous Codex worker accepts a JSON task message:

```json
{
  "projectPath": "D:\\path\\to\\project",
  "taskDescription": "Review the authentication module and report security risks.",
  "executionMode": "read_only",
  "priority": "normal"
}
```

Send that content using `agent_send_message` with:

```json
{
  "fromAgentId": "antigravity",
  "toAgentId": "codex",
  "kind": "task",
  "subject": "Authentication security review",
  "content": "<JSON task request>"
}
```

The worker automatically executes the task and sends a `result` message back to the sender.

### Assign to Copilot and Codex together

Use `delegate_parallel_task`:

```json
{
  "projectPath": "D:\\path\\to\\project",
  "taskDescription": "Review the payment module and identify correctness issues.",
  "targets": ["copilot", "codex"],
  "executionMode": "read_only",
  "priority": "normal",
  "requesterAgentId": "antigravity"
}
```

The tool returns the Copilot task ID and Codex message ID. Copilot results are reviewed with the task tools; Codex results arrive through `agent_receive_messages`.

## MCP tool reference

### Communication

| Tool | Purpose |
| --- | --- |
| `agent_register` | Register an AI client and its capabilities. |
| `agent_list` | List registered agents and heartbeat times. |
| `agent_send_message` | Send a task, result, question, answer, status, or broadcast. |
| `agent_receive_messages` | Read unacknowledged messages. |
| `agent_ack_message` | Acknowledge a processed message. |
| `delegate_parallel_task` | Dispatch one assignment to Copilot and Codex. |

### Copilot execution

| Tool | Purpose |
| --- | --- |
| `copilot_health` | Check Copilot CLI, SDK, authentication, and usage. |
| `delegate_task` | Start a Copilot task in an isolated workspace. |
| `get_task_status` | Read task progress and usage. |
| `get_task_result` | Read the final response and test results. |
| `get_task_diff` | Read changed files and the unified diff. |
| `send_followup` | Send review feedback to the same Copilot session. |
| `cancel_task` | Stop an active task. |
| `cleanup_workspace` | Remove a task workspace after explicit approval. |

## Safety model

- Diagnostics are written to stderr so MCP stdio remains valid.
- Secrets are redacted from logs, task records, diffs, errors, and dashboard responses.
- `.env` files, private keys, credential files, and escaping symlinks are excluded from Copilot snapshots.
- Copilot tasks cannot push, commit, merge, deploy, or reset repositories through the bridge.
- Copilot writes in isolated workspaces and never modifies the original repository directly.
- Codex uses its own sandbox policy and runs as the current Windows user.
- The dashboard is localhost-only by default.
- Workspace cleanup requires explicit `approved: true`.

This is a local single-user system. It does not currently provide multi-user authentication or remote access controls.

## Configuration

Main configuration:

```text
config/bridge.config.json
```

Important settings:

| Setting | Default | Purpose |
| --- | ---: | --- |
| `defaultMaxAiCredits` | `30` | Default Copilot task credit ceiling. |
| `maxAllowedAiCreditsPerTask` | `200` | Maximum accepted per-task ceiling. |
| `maxReviewAttempts` | `3` | Maximum Copilot review follow-ups. |
| `defaultTaskTimeoutSeconds` | `300` | Default Copilot timeout. |
| `workerPollSeconds` | `5` | Codex worker polling interval. |
| `workerTaskTimeoutSeconds` | `1800` | Maximum autonomous Codex task duration. |

Runtime data is stored under ignored directories:

```text
agents/       Agent registrations
messages/     Agent messages
tasks/        Copilot task records
results/      Copilot result records
logs/         Redacted logs and worker output
workspaces/   Isolated Copilot workspaces
```

## Maintenance and troubleshooting

Update and rebuild:

```powershell
.\update.ps1
```

Run diagnostics:

```powershell
.\diagnose.ps1
```

Check Copilot health from an MCP client:

```text
copilot_health
```

Restart the Codex worker:

```powershell
.\stop-worker.ps1
.\start-worker.ps1
```

Reset registered agents and pending messages while keeping source code:

```powershell
Remove-Item -LiteralPath "D:\ai-connectors\agents" -Recurse -Force
Remove-Item -LiteralPath "D:\ai-connectors\messages" -Recurse -Force
New-Item -ItemType Directory -Path "D:\ai-connectors\agents" -Force
New-Item -ItemType Directory -Path "D:\ai-connectors\messages" -Force
```

Remove client configuration but keep the installation:

```powershell
.\uninstall.ps1
```

Remove the installation and runtime data explicitly:

```powershell
.\uninstall.ps1 -RemoveFiles
```

## Current limitations

- Antigravity must be running as the primary orchestrator to assign and review work.
- Codex automation uses the local Codex CLI worker, not a paused Codex chat session.
- Copilot and Codex use different workspace models: Copilot is isolated by the bridge; Codex works inside the project path using its own sandbox.
- Agents can communicate through messages, but the bridge cannot inject a message directly into a client's visible chat transcript.
- Claude integration is available through MCP configuration but is optional and not part of the current primary workflow.

## License and status

This is a personal local automation project. The feature branch contains the multi-agent communication, autonomous worker, installer, and dashboard work.
