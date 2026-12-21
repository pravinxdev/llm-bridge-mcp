import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import {
  CopilotClient,
  RuntimeConnection,
  type CopilotSession,
  type PermissionRequest,
  type PermissionRequestResult,
  type SessionEvent,
} from "@microsoft/copilot-sdk";
import { loadBridgeConfig, resolveCopilotCliPath } from "./config.js";
import { appendTaskLog, logger } from "./logger.js";
import {
  classifyShellCommand,
  estimateAiCredits,
  isPathInside,
  isSecretFilePath,
  redactSecrets,
} from "./security.js";
import {
  computePromptHash,
  findDuplicateTask,
  generateTaskId,
  loadTask,
  saveTask,
  saveTaskResult,
  type TaskMode,
  type TaskPriority,
  type TaskRecord,
} from "./store.js";
import { createIsolatedWorkspace, detectGitRepository, getWorkspaceDiff } from "./git-workspace.js";
import { registerAgent, sendAgentMessage } from "./agent-bus.js";

const NANO_AIU_PER_CREDIT = 1_000_000_000;

interface ActiveExecution {
  taskId: string;
  engine: "sdk" | "cli-fallback";
  session?: CopilotSession;
  childProcess?: ChildProcess;
  cancelled: boolean;
  timeoutTimer?: NodeJS.Timeout;
  promise: Promise<void>;
}

export interface HealthReport {
  status: "healthy" | "degraded" | "unhealthy";
  bridgeVersion: string;
  nodeVersion: string;
  platform: string;
  cli: {
    resolvedPath: string;
    verified: boolean;
    version: string | null;
    candidatesChecked: string[];
  };
  sdk: {
    available: boolean;
    connected: boolean;
    protocolVersion: number | null;
    error: string | null;
  };
  auth: {
    isAuthenticated: boolean;
    authType: string | null;
    login: string | null;
    host: string | null;
    statusMessage: string | null;
  };
  activeTasks: number;
  configSummary: {
    bridgeRoot: string;
    defaultMaxAiCredits: number;
    maxAllowedAiCreditsPerTask: number;
    maxReviewAttempts: number;
    defaultTaskTimeoutSeconds: number;
  };
}

function buildWorkerSystemPrompt(task: TaskRecord): string {
  const modeRule =
    task.mode === "read_only"
      ? "MODE: READ ONLY. Do not modify or create files."
      : task.mode === "write"
      ? "MODE: WRITE ONLY inside the isolated workspace. Do not run arbitrary shell commands."
      : "MODE: WRITE + ALLOWED TESTS inside the isolated workspace. Only run approved test/build/read-only commands.";

  return [
    "You are the delegated secondary coding agent working for Antigravity (AGY).",
    modeRule,
    `ISOLATED WORKSPACE: ${task.workspace.workspacePath}`,
    "RULES:",
    "1. Work strictly on the assigned task inside the workspace directory.",
    "2. Inspect relevant files before editing.",
    "3. Preserve unrelated code and existing user snapshot changes.",
    "4. Never read, print, modify, or expose .env files, tokens, keys, or secrets.",
    "5. Never run git commit, git push, git merge, git rebase, git reset, deployments, or recursive deletions.",
    "6. Do not claim tests passed unless you actually executed them.",
    "7. End with a concise summary listing: files changed, files inspected, tests run (with outcomes), and remaining issues.",
  ].join("\n");
}

function recordPermissionAudit(
  task: TaskRecord,
  kind: string,
  target: string,
  decision: "approved" | "rejected",
  reason: string
): void {
  const safeTarget = redactSecrets(target).slice(0, 240);
  const safeReason = redactSecrets(reason).slice(0, 240);
  task.permissionAudit.push({
    timestamp: new Date().toISOString(),
    kind,
    target: safeTarget,
    decision,
    reason: safeReason,
  });
  if (task.permissionAudit.length > 200) {
    task.permissionAudit.splice(0, task.permissionAudit.length - 200);
  }
  appendTaskLog(task.taskId, `PERMISSION [${decision}] ${kind} target="${safeTarget}" reason="${safeReason}"`);
}

function extractNanoAiu(obj: unknown): number | null {
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Record<string, unknown>;
  if (typeof rec.totalNanoAiu === "number" && Number.isFinite(rec.totalNanoAiu)) {
    return rec.totalNanoAiu;
  }
  if (typeof rec.nanoAiu === "number" && Number.isFinite(rec.nanoAiu)) {
    return rec.nanoAiu;
  }
  if (rec.copilotUsage && typeof rec.copilotUsage === "object") {
    const cu = rec.copilotUsage as Record<string, unknown>;
    if (typeof cu.totalNanoAiu === "number" && Number.isFinite(cu.totalNanoAiu)) {
      return cu.totalNanoAiu;
    }
    if (typeof cu.nanoAiu === "number" && Number.isFinite(cu.nanoAiu)) {
      return cu.nanoAiu;
    }
  }
  return null;
}

export class CopilotBridgeManager {
  private client: CopilotClient | null = null;
  private clientStartPromise: Promise<CopilotClient> | null = null;
  private activeExecutions = new Map<string, ActiveExecution>();
  private shuttingDown = false;

  constructor() {
    // The built-in Copilot adapter participates in the same registry as external
    // MCP clients. It can publish task results to the requesting agent.
    registerAgent({
      agentId: "copilot",
      displayName: "GitHub Copilot",
      provider: "copilot",
      role: "subordinate",
      capabilities: ["coding", "testing", "review"],
    });
  }

  private async getClient(): Promise<CopilotClient> {
    if (this.shuttingDown) {
      throw new Error("Bridge manager is shutting down.");
    }
    if (this.client) return this.client;
    if (this.clientStartPromise) return this.clientStartPromise;

    this.clientStartPromise = (async () => {
      const config = loadBridgeConfig();
      const resolvedCli = resolveCopilotCliPath(config.copilotCliPath);
      if (!resolvedCli.verified) {
        throw new Error(
          `Verified GitHub Copilot CLI binary not found. Checked: ${resolvedCli.candidatesChecked.join(", ")}`
        );
      }

      logger.info("Starting Copilot SDK client", { cliPath: resolvedCli.path });
      const client = new CopilotClient({
        mode: "coding-agent",
        runtime: RuntimeConnection.forSpawnedStdio({ path: resolvedCli.path }),
        github: { useLoggedInUser: true },
        observability: { logLevel: "warning" },
      });
      await client.start();
      this.client = client;
      return client;
    })().finally(() => {
      this.clientStartPromise = null;
    });

    return this.clientStartPromise;
  }

  private async resetClient(): Promise<void> {
    const existing = this.client;
    this.client = null;
    if (existing) {
      try {
        await existing.stop();
      } catch {
        try {
          await existing.forceStop();
        } catch {
          // ignore
        }
      }
    }
  }

  async checkHealth(): Promise<HealthReport> {
    const config = loadBridgeConfig();
    const resolvedCli = resolveCopilotCliPath(config.copilotCliPath);

    let cliVersion: string | null = null;
    if (resolvedCli.verified) {
      try {
        const versionRes = await new Promise<string>((resolve) => {
          const child = spawn(resolvedCli.path, ["--version"], {
            windowsHide: true,
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "";
          child.stdout?.on("data", (d) => (out += d.toString()));
          child.stderr?.on("data", (d) => (out += d.toString()));
          child.on("close", () => resolve(out.trim()));
          child.on("error", () => resolve(""));
          setTimeout(() => {
            child.kill();
            resolve(out.trim());
          }, 8000).unref();
        });
        cliVersion = versionRes || null;
      } catch {
        cliVersion = null;
      }
    }

    let sdkConnected = false;
    let protocolVersion: number | null = null;
    let sdkError: string | null = null;
    let auth: HealthReport["auth"] = {
      isAuthenticated: false,
      authType: null,
      login: null,
      host: null,
      statusMessage: null,
    };

    try {
      const client = await this.getClient();
      const status = await client.getStatus();
      protocolVersion = status.protocolVersion;
      if (!cliVersion && status.version) cliVersion = status.version;
      sdkConnected = true;

      const authStatus = await client.getAuthStatus();
      auth = {
        isAuthenticated: Boolean(authStatus.isAuthenticated),
        authType: authStatus.authType ?? null,
        login: authStatus.login ?? null,
        host: authStatus.host ?? null,
        statusMessage: authStatus.statusMessage ? redactSecrets(authStatus.statusMessage) : null,
      };
    } catch (err) {
      sdkError = redactSecrets(err instanceof Error ? err.message : String(err));
      logger.warn("Health check SDK probe failed", { error: sdkError });
    }

    const status: HealthReport["status"] =
      resolvedCli.verified && sdkConnected && auth.isAuthenticated
        ? "healthy"
        : resolvedCli.verified
        ? "degraded"
        : "unhealthy";

    return {
      status,
      bridgeVersion: "1.0.0",
      nodeVersion: process.version,
      platform: process.platform,
      cli: {
        resolvedPath: resolvedCli.path,
        verified: resolvedCli.verified,
        version: cliVersion,
        candidatesChecked: resolvedCli.candidatesChecked,
      },
      sdk: {
        available: true,
        connected: sdkConnected,
        protocolVersion,
        error: sdkError,
      },
      auth,
      activeTasks: this.activeExecutions.size,
      configSummary: {
        bridgeRoot: config.bridgeRoot,
        defaultMaxAiCredits: config.defaultMaxAiCredits,
        maxAllowedAiCreditsPerTask: config.maxAllowedAiCreditsPerTask,
        maxReviewAttempts: config.maxReviewAttempts,
        defaultTaskTimeoutSeconds: config.defaultTaskTimeoutSeconds,
      },
    };
  }

  private createPermissionHandler(
    task: TaskRecord,
    approvedDangerous: boolean
  ): (request: PermissionRequest) => PermissionRequestResult {
    const config = loadBridgeConfig();
    const workspaceRoot = path.resolve(task.workspace.workspacePath);

    return (request: PermissionRequest): PermissionRequestResult => {
      switch (request.kind) {
        case "read": {
          const reqPath = request.path ? path.resolve(workspaceRoot, request.path) : workspaceRoot;
          if (!isPathInside(reqPath, workspaceRoot)) {
            recordPermissionAudit(task, "read", reqPath, "rejected", "Path is outside isolated workspace");
            return {
              kind: "reject",
              feedback: "Reading files outside the isolated workspace is not allowed.",
            };
          }
          const rel = path.relative(workspaceRoot, reqPath);
          if (rel && isSecretFilePath(rel, config.extraExcludedFilePatterns)) {
            recordPermissionAudit(task, "read", rel, "rejected", "Secret or credential file is blocked");
            return {
              kind: "reject",
              feedback: "Access to .env, secret, or credential files is blocked.",
            };
          }
          recordPermissionAudit(task, "read", rel || ".", "approved", "Read inside workspace");
          return { kind: "approved" };
        }

        case "write": {
          if (task.mode === "read_only") {
            recordPermissionAudit(
              task,
              "write",
              request.fileName ?? "(unknown)",
              "rejected",
              "Task is in read_only mode"
            );
            return {
              kind: "reject",
              feedback: "This task is read_only. Do not modify or create files.",
            };
          }

          const rawFile = request.fileName ?? "";
          if (!rawFile) {
            recordPermissionAudit(task, "write", "(empty)", "rejected", "Missing fileName");
            return { kind: "reject", feedback: "Write request missing fileName." };
          }

          const targetPath = path.resolve(workspaceRoot, rawFile);
          if (!isPathInside(targetPath, workspaceRoot)) {
            recordPermissionAudit(
              task,
              "write",
              targetPath,
              "rejected",
              "Path is outside isolated workspace"
            );
            return {
              kind: "reject",
              feedback: "Writing outside the isolated workspace is forbidden.",
            };
          }

          const rel = path.relative(workspaceRoot, targetPath);
          const relPosix = rel.replace(/\\/g, "/");
          if (relPosix === ".git" || relPosix.startsWith(".git/")) {
            recordPermissionAudit(task, "write", relPosix, "rejected", "Direct .git writes are forbidden");
            return {
              kind: "reject",
              feedback: "Modifying Git internals (.git) is forbidden.",
            };
          }

          if (isSecretFilePath(relPosix, config.extraExcludedFilePatterns)) {
            recordPermissionAudit(
              task,
              "write",
              relPosix,
              "rejected",
              "Writing secret/env files is blocked"
            );
            return {
              kind: "reject",
              feedback: "Modifying .env, secret, or credential files is blocked.",
            };
          }

          recordPermissionAudit(task, "write", relPosix, "approved", "Write inside isolated workspace");
          return { kind: "approved" };
        }

        case "shell": {
          const cmd = request.fullCommandText ?? "";
          const classification = classifyShellCommand(cmd, config.allowedTestCommandPrefixes);

          if (classification.safety === "dangerous") {
            if (approvedDangerous) {
              recordPermissionAudit(
                task,
                "shell",
                cmd,
                "approved",
                `Explicitly approved dangerous command: ${classification.reason}`
              );
              return { kind: "approved" };
            }
            recordPermissionAudit(task, "shell", cmd, "rejected", classification.reason);
            return {
              kind: "reject",
              feedback: `Blocked dangerous command (${classification.reason}). Explicit user approval is required.`,
            };
          }

          if (classification.safety === "safe_read") {
            recordPermissionAudit(task, "shell", cmd, "approved", classification.reason);
            return { kind: "approved" };
          }

          if (classification.safety === "allowed_test_build") {
            if (task.mode === "write_with_tests") {
              recordPermissionAudit(task, "shell", cmd, "approved", classification.reason);
              return { kind: "approved" };
            }
            recordPermissionAudit(
              task,
              "shell",
              cmd,
              "rejected",
              `Test/build shell commands not allowed in mode=${task.mode}`
            );
            return {
              kind: "reject",
              feedback: `Shell commands are restricted in ${task.mode} mode. Return your changes so AGY can run tests.`,
            };
          }

          if (approvedDangerous) {
            recordPermissionAudit(
              task,
              "shell",
              cmd,
              "approved",
              "Explicitly approved non-allowlisted command"
            );
            return { kind: "approved" };
          }

          recordPermissionAudit(task, "shell", cmd, "rejected", classification.reason);
          return {
            kind: "reject",
            feedback: `Command not in bridge allowlist (${classification.reason}). Explicit approval required.`,
          };
        }

        default: {
          recordPermissionAudit(
            task,
            request.kind,
            "(n/a)",
            "rejected",
            `Tool permission kind "${request.kind}" is denied by default`
          );
          return {
            kind: "reject",
            feedback: `Permission kind "${request.kind}" is disabled by bridge security policy.`,
          };
        }
      }
    };
  }

  private attachSessionListeners(
    task: TaskRecord,
    session: CopilotSession,
    exec: ActiveExecution,
    onCreditCeiling: () => void
  ): { unsubscribe: () => void; getLastAssistantText: () => string } {
    const toolCommands = new Map<string, string>();
    let lastAssistantText = "";

    const unsubscribe = session.on((event: SessionEvent) => {
      task.progress.lastEvent = event.type;
      task.progress.updatedAt = new Date().toISOString();

      switch (event.type) {
        case "assistant.message_delta": {
          const delta = (event.data as { deltaContent?: string }).deltaContent ?? "";
          if (delta) {
            task.progress.streamingPreview = (task.progress.streamingPreview + delta).slice(-1200);
          }
          break;
        }
        case "assistant.message": {
          const content = (event.data as { content?: string }).content ?? "";
          if (content) {
            lastAssistantText = content;
            task.progress.streamingPreview = content.slice(-1200);
          }
          break;
        }
        case "assistant.usage": {
          const data = event.data as unknown as Record<string, unknown>;
          task.usage.modelCalls += 1;
          if (typeof data.model === "string" && !task.usage.modelsUsed.includes(data.model)) {
            task.usage.modelsUsed.push(data.model);
          }
          if (typeof data.inputTokens === "number") task.usage.inputTokens += data.inputTokens;
          if (typeof data.outputTokens === "number") task.usage.outputTokens += data.outputTokens;
          if (typeof data.cacheReadTokens === "number") task.usage.cacheReadTokens += data.cacheReadTokens;
          if (typeof data.cacheWriteTokens === "number") task.usage.cacheWriteTokens += data.cacheWriteTokens;
          if (typeof data.reasoningTokens === "number") task.usage.reasoningTokens += data.reasoningTokens;

          const nano = extractNanoAiu(data);
          if (nano !== null) {
            task.usage.totalNanoAiu += nano;
            task.usage.actualCredits = Number((task.usage.totalNanoAiu / NANO_AIU_PER_CREDIT).toFixed(6));
            if (task.usage.aiCreditsStatus === "unavailable") {
              task.usage.aiCreditsStatus = data.aiCreditsStatus === "partial" ? "partial" : "complete";
            } else if (data.aiCreditsStatus === "partial") {
              task.usage.aiCreditsStatus = "partial";
            }
          } else if (typeof data.cost === "number") {
            task.usage.premiumRequestCost += data.cost;
          }

          if (
            typeof task.usage.actualCredits === "number" &&
            task.usage.actualCredits >= task.usage.creditCeiling &&
            !task.usage.ceilingExceeded &&
            !exec.cancelled
          ) {
            task.usage.ceilingExceeded = true;
            task.warnings.push(
              `Per-task AI credit ceiling (${task.usage.creditCeiling}) reached at ${task.usage.actualCredits} credits; aborting turn.`
            );
            appendTaskLog(task.taskId, `CREDIT_CEILING_EXCEEDED actual=${task.usage.actualCredits} ceiling=${task.usage.creditCeiling}`);
            onCreditCeiling();
          }
          saveTask(task);
          break;
        }
        case "tool.execution_start": {
          const data = event.data as { toolCallId?: string; toolName?: string; arguments?: Record<string, unknown> };
          task.progress.toolCallsExecuted += 1;
          const cmd =
            data.arguments && typeof data.arguments.command === "string"
              ? data.arguments.command
              : undefined;
          if (data.toolCallId && cmd) {
            toolCommands.set(data.toolCallId, redactSecrets(cmd));
          }
          appendTaskLog(task.taskId, `TOOL_START ${data.toolName ?? "unknown"}`);
          break;
        }
        case "tool.execution_complete": {
          const data = event.data as { toolCallId?: string; success?: boolean; error?: { message?: string } };
          if (data.toolCallId && toolCommands.has(data.toolCallId)) {
            const cmd = toolCommands.get(data.toolCallId)!;
            task.testResults.push({
              command: cmd,
              outcome: data.success ? "passed" : `failed${data.error?.message ? `: ${redactSecrets(data.error.message)}` : ""}`,
            });
          }
          break;
        }
        case "session.shutdown": {
          const data = event.data as unknown as Record<string, unknown>;
          const totalNano = extractNanoAiu(data);
          if (totalNano !== null && totalNano > task.usage.totalNanoAiu) {
            task.usage.totalNanoAiu = totalNano;
            task.usage.actualCredits = Number((totalNano / NANO_AIU_PER_CREDIT).toFixed(6));
          }
          if (typeof data.totalPremiumRequestCost === "number") {
            task.usage.premiumRequestCost = Math.max(
              task.usage.premiumRequestCost,
              data.totalPremiumRequestCost
            );
          }
          break;
        }
        case "session.error": {
          const msg = (event.data as { message?: string }).message ?? "Unknown session error";
          const safe = redactSecrets(msg);
          task.errors.push(safe);
          appendTaskLog(task.taskId, `SESSION_ERROR ${safe}`);
          break;
        }
      }
    });

    return {
      unsubscribe,
      getLastAssistantText: () => lastAssistantText,
    };
  }

  async delegateTask(params: {
    projectPath: string;
    taskDescription: string;
    priority: TaskPriority;
    mode: TaskMode;
    model?: string;
    maxAiCredits?: number;
    timeoutSeconds?: number;
    allowDuplicate?: boolean;
    approvedDangerousCommands?: boolean;
    waitForCompletion?: boolean;
    requesterAgentId?: string;
  }): Promise<{ task: TaskRecord; deduplicated: boolean }> {
    const config = loadBridgeConfig();
    const repo = detectGitRepository(params.projectPath);
    if (!repo.isGitRepo) {
      throw new Error(`Project path must be inside a Git repository: ${params.projectPath}`);
    }

    const promptHash = computePromptHash(repo.repoRoot, params.mode, params.taskDescription);
    if (!params.allowDuplicate) {
      const dup = findDuplicateTask(promptHash, config.duplicateWindowSeconds);
      if (dup) {
        logger.info("Returning duplicate task instead of creating a new call", {
          taskId: dup.taskId,
          status: dup.status,
        });
        return { task: dup, deduplicated: true };
      }
    }

    const taskId = generateTaskId();
    const creditCeiling = Math.min(
      config.maxAllowedAiCreditsPerTask,
      Math.max(1, params.maxAiCredits ?? config.defaultMaxAiCredits)
    );
    const timeoutSeconds = Math.min(
      config.maxTaskTimeoutSeconds,
      Math.max(30, params.timeoutSeconds ?? config.defaultTaskTimeoutSeconds)
    );
    const estimatedCredits = estimateAiCredits(params.taskDescription, params.mode, params.priority);
    const logFile = path.join(config.logsDir, `task-${taskId}.log`);

    const task: TaskRecord = {
      taskId,
      engine: "sdk",
      status: "preparing_workspace",
      priority: params.priority,
      mode: params.mode,
      model: params.model?.trim() || config.defaultModel || undefined,
      projectPath: repo.repoRoot,
      prompt: params.taskDescription,
      promptHash,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      reviewAttempt: 0,
      maxReviewAttempts: config.maxReviewAttempts,
      escalateToUser: false,
      workspace: {
        isolated: false,
        repoRoot: repo.repoRoot,
        workspacePath: "",
        baseBranch: repo.branch,
        baseCommit: repo.headCommit,
        copiedFilesCount: 0,
        modifiedSnapshotFiles: [],
        untrackedSnapshotFiles: [],
        excludedSecretFiles: [],
        excludedOversizedFiles: [],
        cleanedUp: false,
      },
      usage: {
        estimatedCredits,
        actualCredits: null,
        aiCreditsStatus: "unavailable",
        totalNanoAiu: 0,
        premiumRequestCost: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        modelCalls: 0,
        modelsUsed: [],
        creditCeiling,
        ceilingExceeded: false,
      },
      progress: {
        phase: "preparing_workspace",
        toolCallsExecuted: 0,
        streamingPreview: "",
        updatedAt: new Date().toISOString(),
      },
      changedFiles: [],
      testResults: [],
      finalResponse: "",
      errors: [],
      warnings: [],
      permissionAudit: [],
      turns: [],
      logFile,
    };

    saveTask(task);
    appendTaskLog(taskId, `TASK_CREATED mode=${task.mode} priority=${task.priority} repo=${repo.repoRoot}`);

    try {
      const workspace = createIsolatedWorkspace(taskId, repo.repoRoot, {
        readOnly: task.mode === "read_only",
      });
      task.workspace = workspace;
      if (workspace.excludedSecretFiles.length > 0) {
        task.warnings.push(
          `Excluded ${workspace.excludedSecretFiles.length} secret/credential file(s) from isolated snapshot.`
        );
      }
      if (workspace.modifiedSnapshotFiles.length > 0 || workspace.untrackedSnapshotFiles.length > 0) {
        appendTaskLog(
          taskId,
          `SNAPSHOT_PRESERVED modified=${workspace.modifiedSnapshotFiles.length} untracked=${workspace.untrackedSnapshotFiles.length}`
        );
      }
      task.status = "queued";
      task.progress.phase = "queued";
      saveTask(task);
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      task.status = "failed";
      task.errors.push(`Workspace preparation failed: ${msg}`);
      task.completedAt = new Date().toISOString();
      saveTask(task);
      saveTaskResult(task);
      throw new Error(`Workspace preparation failed: ${msg}`);
    }

    const exec = this.startTurnExecution(task, params.taskDescription, {
      isFollowup: false,
      timeoutSeconds,
      approvedDangerous: Boolean(params.approvedDangerousCommands),
      requesterAgentId: params.requesterAgentId,
    });

    if (params.waitForCompletion) {
      await exec.promise;
      const latest = loadTask(taskId) ?? task;
      return { task: latest, deduplicated: false };
    }

    return { task, deduplicated: false };
  }

  async sendFollowup(params: {
    taskId: string;
    feedback: string;
    timeoutSeconds?: number;
    approvedDangerousCommands?: boolean;
    waitForCompletion?: boolean;
  }): Promise<TaskRecord> {
    const config = loadBridgeConfig();
    const task = loadTask(params.taskId);
    if (!task) {
      throw new Error(`Task not found: ${params.taskId}`);
    }
    if (this.activeExecutions.has(task.taskId)) {
      throw new Error(`Task ${task.taskId} is currently running. Wait for completion or cancel it first.`);
    }
    if (task.workspace.cleanedUp || !fs.existsSync(task.workspace.workspacePath)) {
      throw new Error(`Workspace for task ${task.taskId} is no longer available (cleaned up or deleted).`);
    }
    if (task.reviewAttempt >= task.maxReviewAttempts) {
      task.escalateToUser = true;
      task.warnings.push(
        `Maximum review correction attempts (${task.maxReviewAttempts}) reached. Escalate unresolved issues to the user.`
      );
      saveTask(task);
      saveTaskResult(task);
      throw new Error(
        `Review loop cap reached (${task.reviewAttempt}/${task.maxReviewAttempts} attempts). Escalate unresolved issues to the user.`
      );
    }

    task.reviewAttempt += 1;
    task.status = "queued";
    task.progress.phase = `review_attempt_${task.reviewAttempt}`;
    task.progress.streamingPreview = "";
    saveTask(task);

    const timeoutSeconds = Math.min(
      config.maxTaskTimeoutSeconds,
      Math.max(30, params.timeoutSeconds ?? config.defaultTaskTimeoutSeconds)
    );

    const exec = this.startTurnExecution(task, params.feedback, {
      isFollowup: true,
      timeoutSeconds,
      approvedDangerous: Boolean(params.approvedDangerousCommands),
    });

    if (params.waitForCompletion) {
      await exec.promise;
      return loadTask(task.taskId) ?? task;
    }

    return task;
  }

  private startTurnExecution(
    task: TaskRecord,
    prompt: string,
    opts: { isFollowup: boolean; timeoutSeconds: number; approvedDangerous: boolean; requesterAgentId?: string }
  ): ActiveExecution {
    const exec: ActiveExecution = {
      taskId: task.taskId,
      engine: task.engine,
      cancelled: false,
      promise: Promise.resolve(),
    };

    const run = async () => {
      task.status = "running";
      task.startedAt = task.startedAt ?? new Date().toISOString();
      task.progress.phase = opts.isFollowup ? `running_followup_${task.reviewAttempt}` : "running";
      task.progress.updatedAt = new Date().toISOString();

      const turnNumber = task.turns.length + 1;
      const beforeCredits = task.usage.actualCredits ?? 0;
      const turnRecord = {
        turnNumber,
        kind: (opts.isFollowup ? "followup" : "initial") as "initial" | "followup",
        promptSummary: redactSecrets(prompt).slice(0, 300),
        startedAt: new Date().toISOString(),
      };
      task.turns.push(turnRecord);
      saveTask(task);

      let timedOut = false;
      exec.timeoutTimer = setTimeout(() => {
        timedOut = true;
        exec.cancelled = true;
        appendTaskLog(task.taskId, `TASK_TIMEOUT after ${opts.timeoutSeconds}s`);
        void this.abortActiveExecution(exec);
      }, opts.timeoutSeconds * 1000);
      exec.timeoutTimer.unref();

      try {
        await this.executeViaSdk(task, prompt, opts, exec);
      } catch (sdkErr) {
        if (!exec.cancelled && !task.usage.ceilingExceeded) {
          const sdkMsg = redactSecrets(sdkErr instanceof Error ? sdkErr.message : String(sdkErr));
          logger.warn("SDK execution failed, attempting Copilot CLI fallback", {
            taskId: task.taskId,
            error: sdkMsg,
          });
          appendTaskLog(task.taskId, `SDK_ERROR_FALLBACK ${sdkMsg}`);
          task.warnings.push(`SDK execution failed (${sdkMsg}); used official Copilot CLI fallback.`);
          task.engine = "cli-fallback";
          exec.engine = "cli-fallback";
          await this.resetClient();
          await this.executeViaCliFallback(task, prompt, opts, exec);
        } else if (!exec.cancelled) {
          throw sdkErr;
        }
      } finally {
        if (exec.timeoutTimer) {
          clearTimeout(exec.timeoutTimer);
          exec.timeoutTimer = undefined;
        }
        this.activeExecutions.delete(task.taskId);

        const diffInfo = getWorkspaceDiff(task.workspace.workspacePath, 4000);
        task.changedFiles = diffInfo.changedFiles;

        const afterCredits = task.usage.actualCredits ?? beforeCredits;
        const latestTurn = task.turns[task.turns.length - 1];
        if (latestTurn) {
          latestTurn.completedAt = new Date().toISOString();
          latestTurn.responseText = redactSecrets(task.finalResponse).slice(0, 4000);
          latestTurn.actualCreditsDelta = Number((afterCredits - beforeCredits).toFixed(6));
        }

        if (task.usage.ceilingExceeded) {
          task.status = "credit_limit_exceeded";
        } else if (timedOut) {
          task.status = "timed_out";
          task.errors.push(`Task timed out after ${opts.timeoutSeconds} seconds.`);
        } else if (exec.cancelled) {
          task.status = "cancelled";
        } else if (task.errors.length > 0 && !task.finalResponse) {
          task.status = "failed";
        } else {
          task.status = "completed";
        }

        task.progress.phase = task.status;
        task.progress.updatedAt = new Date().toISOString();
        task.completedAt = new Date().toISOString();
        saveTask(task);
        saveTaskResult(task);
        appendTaskLog(task.taskId, `TASK_FINISHED status=${task.status} changedFiles=${task.changedFiles.length}`);
        if (opts.requesterAgentId) {
          try {
            sendAgentMessage({
              fromAgentId: "copilot",
              toAgentId: opts.requesterAgentId,
              kind: "result",
              priority: "normal",
              subject: `Copilot task ${task.taskId} ${task.status}`,
              content: JSON.stringify({
                taskId: task.taskId,
                status: task.status,
                finalResponse: task.finalResponse,
                changedFiles: task.changedFiles,
                errors: task.errors,
                warnings: task.warnings,
              }),
              correlationId: task.taskId,
            });
          } catch (err) {
            logger.warn("Unable to publish Copilot result to requesting agent", {
              taskId: task.taskId,
              requesterAgentId: opts.requesterAgentId,
              error: redactSecrets(err instanceof Error ? err.message : String(err)),
            });
          }
        }
      }
    };

    exec.promise = run().catch((err) => {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      task.errors.push(msg);
      if (task.status === "running" || task.status === "queued") {
        task.status = exec.cancelled ? "cancelled" : "failed";
      }
      task.completedAt = new Date().toISOString();
      task.progress.phase = task.status;
      saveTask(task);
      saveTaskResult(task);
      this.activeExecutions.delete(task.taskId);
      logger.error("Task execution failed", { taskId: task.taskId, error: msg });
    });

    this.activeExecutions.set(task.taskId, exec);
    return exec;
  }

  private async executeViaSdk(
    task: TaskRecord,
    prompt: string,
    opts: { isFollowup: boolean; timeoutSeconds: number; approvedDangerous: boolean; requesterAgentId?: string },
    exec: ActiveExecution
  ): Promise<void> {
    const client = await this.getClient();
    const permissionHandler = this.createPermissionHandler(task, opts.approvedDangerous);
    const sessionBaseConfig = {
      model: task.model,
      workingDirectory: task.workspace.workspacePath,
      permissions: { onRequest: permissionHandler },
      systemMessage: {
        mode: "append" as const,
        content: buildWorkerSystemPrompt(task),
      },
      events: { streaming: true },
    };

    let session: CopilotSession;
    if (opts.isFollowup && task.sessionId) {
      appendTaskLog(task.taskId, `SDK_RESUME_SESSION ${task.sessionId}`);
      session = await client.resumeSession(task.sessionId, sessionBaseConfig);
    } else {
      appendTaskLog(task.taskId, "SDK_CREATE_SESSION");
      session = await client.createSession(sessionBaseConfig);
      task.sessionId = session.sessionId;
      saveTask(task);
    }

    exec.session = session;
    const listeners = this.attachSessionListeners(task, session, exec, () => {
      void session.abort().catch(() => undefined);
    });

    try {
      const response = await session.sendAndWait(
        { prompt },
        opts.timeoutSeconds * 1000
      );
      const responseText =
        response?.data?.content?.trim() || listeners.getLastAssistantText().trim();
      if (responseText) {
        task.finalResponse = redactSecrets(responseText);
      }
    } catch (err) {
      if (exec.cancelled || task.usage.ceilingExceeded) {
        const partial = listeners.getLastAssistantText().trim();
        if (partial && !task.finalResponse) {
          task.finalResponse = redactSecrets(partial);
        }
        return;
      }
      throw err;
    } finally {
      listeners.unsubscribe();
      exec.session = undefined;
      try {
        await session.disconnect();
      } catch {
        // ignore disconnect errors; session stays persisted on disk for resumption
      }
    }
  }

  private async executeViaCliFallback(
    task: TaskRecord,
    prompt: string,
    opts: { isFollowup: boolean; timeoutSeconds: number; approvedDangerous: boolean; requesterAgentId?: string },
    exec: ActiveExecution
  ): Promise<void> {
    const config = loadBridgeConfig();
    const resolvedCli = resolveCopilotCliPath(config.copilotCliPath);
    if (!resolvedCli.verified) {
      throw new Error("Copilot CLI binary not found for fallback execution.");
    }

    const usageFile = path.join(config.logsDir, `usage-${task.taskId}-t${task.turns.length}.json`);
    const cliArgs: string[] = [
      "-p",
      `${buildWorkerSystemPrompt(task)}\n\nTASK:\n${prompt}`,
      "-s",
      "--output-format=text",
      `--add-dir=${task.workspace.workspacePath}`,
      `--usage-output-file=${usageFile}`,
      `--max-ai-credits=${Math.max(30, Math.round(task.usage.creditCeiling))}`,
    ];

    if (task.model) {
      cliArgs.push(`--model=${task.model}`);
    }
    if (opts.isFollowup && task.sessionId) {
      cliArgs.push(`--resume=${task.sessionId}`);
    }

    // Restricted tool rules — NEVER use --allow-all
    if (task.mode === "read_only") {
      cliArgs.push("--allow-tool=read");
    } else if (task.mode === "write") {
      cliArgs.push("--allow-tool=read", "--allow-tool=write");
    } else {
      cliArgs.push("--allow-tool=read", "--allow-tool=write");
      for (const prefix of config.allowedTestCommandPrefixes) {
        cliArgs.push(`--allow-tool=shell(${prefix}:*)`);
      }
    }

    // Hard deny rules regardless of mode
    cliArgs.push(
      "--deny-tool=write(.env)",
      "--deny-tool=write(.env.*)",
      "--deny-tool=read(.env)",
      "--deny-tool=read(.env.*)",
      "--deny-tool=shell(git push)",
      "--deny-tool=shell(git commit)",
      "--deny-tool=shell(git merge)",
      "--deny-tool=shell(git rebase)",
      "--deny-tool=shell(git reset)",
      "--deny-tool=shell(npm publish)",
      "--deny-tool=shell(rm)"
    );

    appendTaskLog(task.taskId, `CLI_FALLBACK_START bin=${resolvedCli.path}`);

    await new Promise<void>((resolve, reject) => {
      const child = spawn(resolvedCli.path, cliArgs, {
        cwd: task.workspace.workspacePath,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      exec.childProcess = child;

      let stdout = "";
      let stderr = "";

      child.stdout?.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        stdout += text;
        task.progress.streamingPreview = redactSecrets(stdout).slice(-1200);
      });
      child.stderr?.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });

      child.on("error", (err) => {
        exec.childProcess = undefined;
        reject(err);
      });

      child.on("close", (code) => {
        exec.childProcess = undefined;
        if (fs.existsSync(usageFile)) {
          try {
            const usageJson = JSON.parse(fs.readFileSync(usageFile, "utf8")) as Record<string, unknown>;
            const nano = extractNanoAiu(usageJson);
            if (nano !== null) {
              task.usage.totalNanoAiu = Math.max(task.usage.totalNanoAiu, nano);
              task.usage.actualCredits = Number((task.usage.totalNanoAiu / NANO_AIU_PER_CREDIT).toFixed(6));
              task.usage.aiCreditsStatus = "complete";
            }
            if (typeof usageJson.totalPremiumRequestCost === "number") {
              task.usage.premiumRequestCost = Math.max(
                task.usage.premiumRequestCost,
                usageJson.totalPremiumRequestCost
              );
            }
          } catch {
            // ignore usage parse error
          }
        }

        if (stdout.trim()) {
          task.finalResponse = redactSecrets(stdout.trim());
        }
        if (exec.cancelled) {
          resolve();
          return;
        }
        if (code !== 0) {
          const errMsg = redactSecrets(stderr.trim() || `Copilot CLI exited with code ${code}`);
          task.errors.push(errMsg);
          reject(new Error(errMsg));
          return;
        }
        resolve();
      });
    });
  }

  private async abortActiveExecution(exec: ActiveExecution): Promise<void> {
    if (exec.session) {
      try {
        await exec.session.abort();
      } catch {
        // ignore abort error
      }
    }
    if (exec.childProcess && exec.childProcess.pid) {
      if (process.platform === "win32") {
        spawn("taskkill", ["/PID", String(exec.childProcess.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
      } else {
        exec.childProcess.kill("SIGTERM");
      }
    }
  }

  async cancelTask(taskId: string): Promise<{ cancelled: boolean; status: string; message: string }> {
    const task = loadTask(taskId);
    if (!task) {
      throw new Error(`Task not found: ${taskId}`);
    }

    const exec = this.activeExecutions.get(taskId);
    if (!exec) {
      return {
        cancelled: false,
        status: task.status,
        message: `Task ${taskId} is not actively running (current status: ${task.status}).`,
      };
    }

    exec.cancelled = true;
    appendTaskLog(taskId, "CANCEL_REQUESTED");
    await this.abortActiveExecution(exec);

    // Wait briefly for graceful finalization
    await Promise.race([
      exec.promise,
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]);

    const updated = loadTask(taskId) ?? task;
    return {
      cancelled: true,
      status: updated.status,
      message: `Cancellation signal sent to task ${taskId} (status: ${updated.status}).`,
    };
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const exec of this.activeExecutions.values()) {
      exec.cancelled = true;
      await this.abortActiveExecution(exec);
    }
    await this.resetClient();
  }
}
