import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod";
import { validateProjectPath, redactSecrets } from "./security.js";
import { loadTask, saveTask, saveTaskResult, summarizeUsageHistory } from "./store.js";
import { cleanupIsolatedWorkspace, getWorkspaceDiff } from "./git-workspace.js";
import type { CopilotBridgeManager } from "./copilot-runner.js";
import {
  acknowledgeAgentMessage,
  listAgents,
  receiveAgentMessages,
  registerAgent,
  sendAgentMessage,
} from "./agent-bus.js";

function jsonResult(data: unknown, isError = false) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
    isError,
  };
}

export function registerBridgeTools(
  server: McpServer,
  manager: CopilotBridgeManager
): void {
  server.registerTool(
    "agent_register",
    {
      description: "Register an AI client on the shared bridge so it can exchange tasks, results, questions, and status messages with other AI clients.",
      inputSchema: z.object({
        agentId: z.string().min(1).max(64),
        displayName: z.string().min(1).max(120),
        provider: z.string().min(1).max(80).describe("AI provider or client name, for example antigravity, copilot, codex, or claude."),
        role: z.enum(["primary", "subordinate", "peer"]),
        capabilities: z.array(z.string().min(1).max(100)).max(50).optional(),
      }),
    },
    async (args) => jsonResult(registerAgent(args))
  );

  server.registerTool(
    "agent_list",
    {
      description: "List AI clients registered with the bridge and their roles, capabilities, and last-seen times.",
      inputSchema: z.object({}),
    },
    async () => jsonResult({ agents: listAgents() })
  );

  server.registerTool(
    "agent_send_message",
    {
      description: "Send a provider-neutral message to another registered AI. Use kind=task for assignments and result/question/answer/status for two-way collaboration. Use toAgentId='*' for broadcast.",
      inputSchema: z.object({
        fromAgentId: z.string().min(1).max(64),
        toAgentId: z.string().min(1).max(64),
        kind: z.enum(["task", "result", "question", "answer", "status", "broadcast"]),
        priority: z.enum(["low", "normal", "high"]).default("normal"),
        subject: z.string().min(1).max(240),
        content: z.string().min(1).max(50000),
        correlationId: z.string().max(200).optional(),
        replyToMessageId: z.string().max(200).optional(),
      }),
    },
    async (args) => jsonResult(sendAgentMessage(args))
  );

  server.registerTool(
    "agent_receive_messages",
    {
      description: "Poll an AI client's inbox for unacknowledged messages. Messages stay available until explicitly acknowledged.",
      inputSchema: z.object({
        agentId: z.string().min(1).max(64),
        limit: z.number().int().min(1).max(100).optional(),
      }),
    },
    async ({ agentId, limit }) => jsonResult({ agentId, messages: receiveAgentMessages(agentId, limit) })
  );

  server.registerTool(
    "agent_ack_message",
    {
      description: "Acknowledge a message after the receiving AI has processed it.",
      inputSchema: z.object({
        agentId: z.string().min(1).max(64),
        messageId: z.string().min(1).max(200),
      }),
    },
    async ({ agentId, messageId }) => jsonResult(acknowledgeAgentMessage(agentId, messageId))
  );

  server.registerTool(
    "delegate_parallel_task",
    {
      description: "Dispatch one assignment to Copilot and/or the autonomous Codex worker in parallel. Copilot uses an isolated workspace; Codex uses its configured workspace-write sandbox. Both return results to the requesting agent.",
      inputSchema: z.object({
        projectPath: z.string().min(1).describe("Absolute path to the target Git repository."),
        taskDescription: z.string().min(5).max(20000),
        targets: z.array(z.enum(["copilot", "codex"])).min(1).default(["copilot", "codex"]),
        priority: z.enum(["low", "normal", "high"]).default("normal"),
        executionMode: z.enum(["read_only", "write", "write_with_tests"]).default("write_with_tests"),
        model: z.string().optional(),
        maxAiCredits: z.number().int().min(1).max(200).optional(),
        timeoutSeconds: z.number().int().min(30).max(900).optional(),
        requesterAgentId: z.string().min(1).max(64).default("antigravity"),
      }),
    },
    async (args) => {
      try {
        const validation = validateProjectPath(args.projectPath);
        if (!validation.valid || !validation.resolvedPath) {
          return jsonResult({ error: validation.error ?? "Invalid projectPath" }, true);
        }
        const result: Record<string, unknown> = {
          projectPath: validation.resolvedPath,
          requesterAgentId: args.requesterAgentId,
          dispatchedAt: new Date().toISOString(),
        };
        if (args.targets.includes("copilot")) {
          const dispatched = await manager.delegateTask({
            projectPath: validation.resolvedPath,
            taskDescription: args.taskDescription,
            priority: args.priority,
            mode: args.executionMode,
            model: args.model,
            maxAiCredits: args.maxAiCredits,
            timeoutSeconds: args.timeoutSeconds,
            requesterAgentId: args.requesterAgentId,
            waitForCompletion: false,
          });
          result.copilot = {
            taskId: dispatched.task.taskId,
            status: dispatched.task.status,
            deduplicated: dispatched.deduplicated,
          };
        }
        if (args.targets.includes("codex")) {
          const message = sendAgentMessage({
            fromAgentId: args.requesterAgentId,
            toAgentId: "codex",
            kind: "task",
            priority: args.priority,
            subject: "Parallel assignment from primary agent",
            content: JSON.stringify({
              projectPath: validation.resolvedPath,
              taskDescription: args.taskDescription,
              executionMode: args.executionMode,
              priority: args.priority,
              model: args.model,
            }),
            correlationId: `parallel-${Date.now()}`,
          });
          result.codex = { messageId: message.messageId, status: "queued" };
        }
        return jsonResult(result);
      } catch (err) {
        return jsonResult(
          { error: redactSecrets(err instanceof Error ? err.message : String(err)) },
          true
        );
      }
    }
  );

  // 1. copilot_health
  server.registerTool(
    "copilot_health",
    {
      description:
        "Check GitHub Copilot CLI installation, authentication status, SDK connectivity, bridge configuration, and usage summary.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const health = await manager.checkHealth();
        const usageSummary = summarizeUsageHistory();
        return jsonResult({ ...health, usageSummary });
      } catch (err) {
        return jsonResult(
          { error: redactSecrets(err instanceof Error ? err.message : String(err)) },
          true
        );
      }
    }
  );

  // 2. delegate_task
  server.registerTool(
    "delegate_task",
    {
      description: [
        "Delegate a suitable software engineering task to GitHub Copilot inside an automatically created isolated Git snapshot workspace.",
        "Good candidates: unit tests, documentation, boilerplate, independent modules, small bug fixes, refactoring, repetitive coding.",
        "Keep in AGY: architecture, complex business logic, critical security decisions, final integration, and final code review.",
        "Original repository working tree and .git internals are never modified; .env and secret files are excluded.",
        "Returns a taskId immediately unless waitForCompletion=true.",
      ].join(" "),
      inputSchema: z.object({
        projectPath: z
          .string()
          .min(1)
          .describe("Absolute path to the target Git repository directory."),
        taskDescription: z
          .string()
          .min(5)
          .max(20000)
          .describe("Clear, self-contained task specification for Copilot."),
        priority: z
          .enum(["low", "normal", "high"])
          .default("normal")
          .describe("Task priority."),
        executionMode: z
          .enum(["read_only", "write", "write_with_tests"])
          .default("write_with_tests")
          .describe(
            "read_only: inspect only; write: edit files in isolated workspace without shell tests; write_with_tests: edit files and run allowlisted test/build commands."
          ),
        model: z
          .string()
          .optional()
          .describe("Optional Copilot model ID override."),
        maxAiCredits: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("Optional per-task AI credit soft cap (defaults to bridge config, usually 30)."),
        timeoutSeconds: z
          .number()
          .int()
          .min(30)
          .max(900)
          .optional()
          .describe("Optional execution timeout in seconds."),
        allowDuplicate: z
          .boolean()
          .optional()
          .describe("If true, bypass recent duplicate task detection."),
        approvedDangerousCommands: z
          .boolean()
          .optional()
          .describe(
            "Must remain false unless the user explicitly approved dangerous/non-allowlisted shell commands."
          ),
        waitForCompletion: z
          .boolean()
          .optional()
          .describe("If true, wait until the delegated task finishes before returning."),
        requesterAgentId: z
          .string()
          .max(64)
          .optional()
          .describe("Registered agent that should receive Copilot's result as an agent message when the task finishes."),
      }),
    },
    async (args) => {
      try {
        const validation = validateProjectPath(args.projectPath);
        if (!validation.valid || !validation.resolvedPath) {
          return jsonResult({ error: validation.error ?? "Invalid projectPath" }, true);
        }

        const { task, deduplicated } = await manager.delegateTask({
          projectPath: validation.resolvedPath,
          taskDescription: args.taskDescription,
          priority: args.priority,
          mode: args.executionMode,
          model: args.model,
          maxAiCredits: args.maxAiCredits,
          timeoutSeconds: args.timeoutSeconds,
          allowDuplicate: args.allowDuplicate,
          approvedDangerousCommands: args.approvedDangerousCommands,
          waitForCompletion: args.waitForCompletion,
          requesterAgentId: args.requesterAgentId,
        });

        return jsonResult({
          taskId: task.taskId,
          status: task.status,
          engine: task.engine,
          sessionId: task.sessionId ?? null,
          deduplicated,
          workspacePath: task.workspace.workspacePath,
          excludedSecretFilesCount: task.workspace.excludedSecretFiles.length,
          preservedModifiedCount: task.workspace.modifiedSnapshotFiles.length,
          preservedUntrackedCount: task.workspace.untrackedSnapshotFiles.length,
          usage: task.usage,
          warnings: task.warnings,
          nextStep:
            task.status === "completed"
              ? "Call get_task_result and get_task_diff to review changes."
              : "Poll get_task_status until completed, then call get_task_result and get_task_diff.",
        });
      } catch (err) {
        return jsonResult(
          { error: redactSecrets(err instanceof Error ? err.message : String(err)) },
          true
        );
      }
    }
  );

  // 3. get_task_status
  server.registerTool(
    "get_task_status",
    {
      description:
        "Return current progress, execution state, tool call count, session ID, and AI credit usage for a delegated task.",
      inputSchema: z.object({
        taskId: z.string().min(1).describe("Task ID returned by delegate_task."),
      }),
    },
    async ({ taskId }) => {
      const task = loadTask(taskId);
      if (!task) {
        return jsonResult({ error: `Task not found: ${taskId}` }, true);
      }
      return jsonResult({
        taskId: task.taskId,
        status: task.status,
        engine: task.engine,
        sessionId: task.sessionId ?? null,
        mode: task.mode,
        priority: task.priority,
        reviewAttempt: task.reviewAttempt,
        maxReviewAttempts: task.maxReviewAttempts,
        escalateToUser: task.escalateToUser,
        progress: task.progress,
        usage: task.usage,
        changedFilesCount: task.changedFiles.length,
        errorsCount: task.errors.length,
        warnings: task.warnings,
        createdAt: task.createdAt,
        startedAt: task.startedAt ?? null,
        completedAt: task.completedAt ?? null,
        updatedAt: task.updatedAt,
      });
    }
  );

  // 4. get_task_result
  server.registerTool(
    "get_task_result",
    {
      description:
        "Return Copilot's final response, changed files, executed test results, permission audit summary, usage metrics, and errors for a task.",
      inputSchema: z.object({
        taskId: z.string().min(1).describe("Task ID returned by delegate_task."),
      }),
    },
    async ({ taskId }) => {
      const task = loadTask(taskId);
      if (!task) {
        return jsonResult({ error: `Task not found: ${taskId}` }, true);
      }
      return jsonResult({
        taskId: task.taskId,
        status: task.status,
        engine: task.engine,
        sessionId: task.sessionId ?? null,
        mode: task.mode,
        finalResponse: redactSecrets(task.finalResponse),
        changedFiles: task.changedFiles,
        testResults: task.testResults,
        errors: task.errors.map(redactSecrets),
        warnings: task.warnings.map(redactSecrets),
        usage: task.usage,
        reviewAttempt: task.reviewAttempt,
        maxReviewAttempts: task.maxReviewAttempts,
        escalateToUser: task.escalateToUser,
        workspacePath: task.workspace.workspacePath,
        workspaceCleanedUp: task.workspace.cleanedUp,
        permissionAuditCount: task.permissionAudit.length,
        rejectedPermissions: task.permissionAudit.filter((p) => p.decision === "rejected"),
        turns: task.turns,
      });
    }
  );

  // 5. send_followup
  server.registerTool(
    "send_followup",
    {
      description:
        "Send AGY's code review feedback to the existing persistent Copilot session for fixes. Enforces max review attempts (default 3) before escalating to the user.",
      inputSchema: z.object({
        taskId: z.string().min(1).describe("Task ID whose session should receive feedback."),
        feedback: z
          .string()
          .min(5)
          .max(20000)
          .describe("Specific, actionable review feedback or corrections for Copilot."),
        timeoutSeconds: z
          .number()
          .int()
          .min(30)
          .max(900)
          .optional()
          .describe("Optional timeout in seconds for the follow-up turn."),
        approvedDangerousCommands: z
          .boolean()
          .optional()
          .describe("Only true when user explicitly approved dangerous shell commands."),
        waitForCompletion: z
          .boolean()
          .optional()
          .describe("If true, wait for the follow-up turn to finish."),
      }),
    },
    async (args) => {
      try {
        const task = await manager.sendFollowup({
          taskId: args.taskId,
          feedback: args.feedback,
          timeoutSeconds: args.timeoutSeconds,
          approvedDangerousCommands: args.approvedDangerousCommands,
          waitForCompletion: args.waitForCompletion,
        });
        return jsonResult({
          taskId: task.taskId,
          status: task.status,
          engine: task.engine,
          sessionId: task.sessionId ?? null,
          reviewAttempt: task.reviewAttempt,
          maxReviewAttempts: task.maxReviewAttempts,
          escalateToUser: task.escalateToUser,
          usage: task.usage,
          warnings: task.warnings,
        });
      } catch (err) {
        return jsonResult(
          { error: redactSecrets(err instanceof Error ? err.message : String(err)) },
          true
        );
      }
    }
  );

  // 6. get_task_diff
  server.registerTool(
    "get_task_diff",
    {
      description:
        "Return the Git status, stat summary, changed files list, and unified diff (including new untracked files) from the task's isolated workspace.",
      inputSchema: z.object({
        taskId: z.string().min(1).describe("Task ID returned by delegate_task."),
        maxChars: z
          .number()
          .int()
          .min(1000)
          .max(500000)
          .optional()
          .describe("Maximum diff characters to return (default 120000)."),
      }),
    },
    async ({ taskId, maxChars }) => {
      const task = loadTask(taskId);
      if (!task) {
        return jsonResult({ error: `Task not found: ${taskId}` }, true);
      }
      if (task.workspace.cleanedUp) {
        return jsonResult(
          {
            taskId,
            error: "Workspace has already been cleaned up.",
            changedFiles: task.changedFiles,
          },
          true
        );
      }
      const diffResult = getWorkspaceDiff(task.workspace.workspacePath, maxChars ?? 120_000);
      return jsonResult({
        taskId: task.taskId,
        workspacePath: task.workspace.workspacePath,
        baseBranch: task.workspace.baseBranch,
        baseCommit: task.workspace.baseCommit,
        ...diffResult,
      });
    }
  );

  // 7. cancel_task
  server.registerTool(
    "cancel_task",
    {
      description:
        "Safely abort an actively running Copilot task (aborts SDK session turn or terminates fallback CLI process tree).",
      inputSchema: z.object({
        taskId: z.string().min(1).describe("Task ID to cancel."),
      }),
    },
    async ({ taskId }) => {
      try {
        const result = await manager.cancelTask(taskId);
        return jsonResult({ taskId, ...result });
      } catch (err) {
        return jsonResult(
          { error: redactSecrets(err instanceof Error ? err.message : String(err)) },
          true
        );
      }
    }
  );

  // 8. cleanup_workspace
  server.registerTool(
    "cleanup_workspace",
    {
      description:
        "Delete a completed, failed, or cancelled task's temporary isolated workspace under D:\\ai-connectors\\workspaces. Requires explicit approved=true.",
      inputSchema: z.object({
        taskId: z.string().min(1).describe("Task ID whose temporary workspace should be removed."),
        approved: z
          .boolean()
          .describe("Must be true to confirm deletion of the isolated temporary workspace."),
      }),
    },
    async ({ taskId, approved }) => {
      const task = loadTask(taskId);
      if (!task) {
        return jsonResult({ error: `Task not found: ${taskId}` }, true);
      }
      if (
        task.status === "queued" ||
        task.status === "preparing_workspace" ||
        task.status === "running"
      ) {
        return jsonResult(
          {
            error: `Cannot clean up workspace while task ${taskId} is active (status: ${task.status}). Cancel it first.`,
          },
          true
        );
      }
      const outcome = cleanupIsolatedWorkspace(task.workspace.workspacePath, approved);
      if (outcome.removed) {
        task.workspace.cleanedUp = true;
        task.workspace.cleanedUpAt = new Date().toISOString();
        saveTask(task);
        saveTaskResult(task);
      }
      return jsonResult(
        {
          taskId,
          workspacePath: task.workspace.workspacePath,
          ...outcome,
        },
        !outcome.removed
      );
    }
  );
}
