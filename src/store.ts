import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { loadBridgeConfig } from "./config.js";
import { redactSecrets } from "./security.js";

export type TaskMode = "read_only" | "write" | "write_with_tests";
export type TaskPriority = "low" | "normal" | "high";
export type TaskStatus =
  | "queued"
  | "preparing_workspace"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "credit_limit_exceeded"
  | "timed_out";

export interface PermissionAuditEntry {
  timestamp: string;
  kind: string;
  target: string;
  decision: "approved" | "rejected";
  reason: string;
}

export interface UsageMetrics {
  estimatedCredits: number;
  actualCredits: number | null;
  aiCreditsStatus: "complete" | "partial" | "unavailable";
  totalNanoAiu: number;
  premiumRequestCost: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  modelCalls: number;
  modelsUsed: string[];
  creditCeiling: number;
  ceilingExceeded: boolean;
}

export interface WorkspaceInfo {
  isolated: boolean;
  repoRoot: string;
  workspacePath: string;
  baseBranch: string;
  baseCommit: string | null;
  copiedFilesCount: number;
  modifiedSnapshotFiles: string[];
  untrackedSnapshotFiles: string[];
  excludedSecretFiles: string[];
  excludedOversizedFiles: string[];
  cleanedUp: boolean;
  cleanedUpAt?: string;
}

export interface TaskTurnRecord {
  turnNumber: number;
  kind: "initial" | "followup";
  promptSummary: string;
  startedAt: string;
  completedAt?: string;
  responseText?: string;
  error?: string;
  actualCreditsDelta?: number;
}

export interface TaskRecord {
  taskId: string;
  engine: "sdk" | "cli-fallback";
  sessionId?: string;
  status: TaskStatus;
  priority: TaskPriority;
  mode: TaskMode;
  model?: string;
  projectPath: string;
  prompt: string;
  promptHash: string;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  reviewAttempt: number;
  maxReviewAttempts: number;
  escalateToUser: boolean;
  workspace: WorkspaceInfo;
  usage: UsageMetrics;
  progress: {
    phase: string;
    lastEvent?: string;
    toolCallsExecuted: number;
    streamingPreview: string;
    updatedAt: string;
  };
  changedFiles: string[];
  testResults: Array<{ command: string; outcome: string }>;
  finalResponse: string;
  errors: string[];
  warnings: string[];
  permissionAudit: PermissionAuditEntry[];
  turns: TaskTurnRecord[];
  logFile: string;
}

export interface TaskResultFile {
  taskId: string;
  status: TaskStatus;
  engine: "sdk" | "cli-fallback";
  sessionId?: string;
  completedAt?: string;
  finalResponse: string;
  changedFiles: string[];
  testResults: Array<{ command: string; outcome: string }>;
  errors: string[];
  warnings: string[];
  usage: UsageMetrics;
  reviewAttempt: number;
  maxReviewAttempts: number;
  escalateToUser: boolean;
  workspacePath: string;
  workspaceCleanedUp: boolean;
}

export function generateTaskId(): string {
  const now = new Date();
  const stamp = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace("T", "-")
    .replace(/\..+/, "");
  const rand = crypto.randomBytes(3).toString("hex");
  return `task-${stamp}-${rand}`;
}

export function computePromptHash(projectPath: string, mode: TaskMode, prompt: string): string {
  return crypto
    .createHash("sha256")
    .update(`${projectPath.toLowerCase()}|${mode}|${prompt.trim()}`)
    .digest("hex")
    .slice(0, 16);
}

function taskFilePath(taskId: string): string {
  const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, "");
  return path.join(loadBridgeConfig().tasksDir, `${safeId}.json`);
}

function resultFilePath(taskId: string): string {
  const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, "");
  return path.join(loadBridgeConfig().resultsDir, `${safeId}.json`);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

export function saveTask(task: TaskRecord): void {
  task.updatedAt = new Date().toISOString();
  writeJsonAtomic(taskFilePath(task.taskId), task);
}

export function saveTaskResult(task: TaskRecord): void {
  const result: TaskResultFile = {
    taskId: task.taskId,
    status: task.status,
    engine: task.engine,
    sessionId: task.sessionId,
    completedAt: task.completedAt,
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
  };
  writeJsonAtomic(resultFilePath(task.taskId), result);
}

export function loadTask(taskId: string): TaskRecord | null {
  const filePath = taskFilePath(taskId);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as TaskRecord;
  } catch {
    return null;
  }
}

export function listTasks(): TaskRecord[] {
  const dir = loadBridgeConfig().tasksDir;
  if (!fs.existsSync(dir)) return [];
  const tasks: TaskRecord[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(
        fs.readFileSync(path.join(dir, name), "utf8")
      ) as TaskRecord;
      if (parsed && parsed.taskId) tasks.push(parsed);
    } catch {
      // skip corrupt record
    }
  }
  return tasks.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
}

export function findDuplicateTask(
  promptHash: string,
  windowSeconds: number
): TaskRecord | null {
  if (windowSeconds <= 0) return null;
  const nowMs = Date.now();
  for (const task of listTasks()) {
    if (task.promptHash !== promptHash) continue;
    if (
      task.status === "queued" ||
      task.status === "preparing_workspace" ||
      task.status === "running"
    ) {
      return task;
    }
    const updatedMs = Date.parse(task.updatedAt || task.createdAt);
    if (
      Number.isFinite(updatedMs) &&
      nowMs - updatedMs <= windowSeconds * 1000 &&
      task.status === "completed"
    ) {
      return task;
    }
  }
  return null;
}

export function summarizeUsageHistory(): {
  totalTasks: number;
  activeTasks: number;
  completedTasks: number;
  failedTasks: number;
  cancelledTasks: number;
  totalEstimatedCredits: number;
  totalReportedActualCredits: number;
  tasksWithReportedCredits: number;
  note: string;
} {
  const tasks = listTasks();
  let activeTasks = 0;
  let completedTasks = 0;
  let failedTasks = 0;
  let cancelledTasks = 0;
  let totalEstimatedCredits = 0;
  let totalReportedActualCredits = 0;
  let tasksWithReportedCredits = 0;

  for (const t of tasks) {
    if (t.status === "running" || t.status === "queued" || t.status === "preparing_workspace") {
      activeTasks++;
    } else if (t.status === "completed") {
      completedTasks++;
    } else if (t.status === "cancelled") {
      cancelledTasks++;
    } else {
      failedTasks++;
    }
    totalEstimatedCredits += t.usage?.estimatedCredits ?? 0;
    if (typeof t.usage?.actualCredits === "number") {
      totalReportedActualCredits += t.usage.actualCredits;
      tasksWithReportedCredits++;
    }
  }

  return {
    totalTasks: tasks.length,
    activeTasks,
    completedTasks,
    failedTasks,
    cancelledTasks,
    totalEstimatedCredits: Number(totalEstimatedCredits.toFixed(4)),
    totalReportedActualCredits: Number(totalReportedActualCredits.toFixed(4)),
    tasksWithReportedCredits,
    note: "Per-task credit ceilings are enforced locally as soft caps; monthly account-wide hard spending limits are controlled by GitHub billing settings, not this bridge.",
  };
}
