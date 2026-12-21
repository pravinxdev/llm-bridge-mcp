import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export interface BridgeConfig {
  bridgeRoot: string;
  tasksDir: string;
  resultsDir: string;
  logsDir: string;
  workspacesDir: string;
  agentsDir: string;
  messagesDir: string;
  copilotCliPath: string;
  defaultModel: string;
  defaultMaxAiCredits: number;
  maxAllowedAiCreditsPerTask: number;
  maxReviewAttempts: number;
  defaultTaskTimeoutSeconds: number;
  maxTaskTimeoutSeconds: number;
  maxFileSizeBytesForSnapshot: number;
  maxSnapshotFiles: number;
  duplicateWindowSeconds: number;
  allowedTestCommandPrefixes: string[];
  extraExcludedFilePatterns: string[];
  codexCliPath: string;
  workerPollSeconds: number;
  workerTaskTimeoutSeconds: number;
}

interface RawConfigFile {
  copilotCliPath?: string;
  defaultModel?: string;
  defaultMaxAiCredits?: number;
  maxAllowedAiCreditsPerTask?: number;
  maxReviewAttempts?: number;
  defaultTaskTimeoutSeconds?: number;
  maxTaskTimeoutSeconds?: number;
  maxFileSizeBytesForSnapshot?: number;
  maxSnapshotFiles?: number;
  duplicateWindowSeconds?: number;
  allowedTestCommandPrefixes?: string[];
  extraExcludedFilePatterns?: string[];
  codexCliPath?: string;
  workerPollSeconds?: number;
  workerTaskTimeoutSeconds?: number;
}

const DEFAULT_ALLOWED_TEST_PREFIXES = [
  "npm test",
  "npm run test",
  "npm run typecheck",
  "npm run lint",
  "npm run build",
  "pnpm test",
  "pnpm run test",
  "pnpm typecheck",
  "pnpm lint",
  "pnpm build",
  "node --test",
  "npx tsc --noEmit",
  "npx vitest run",
  "npx jest",
  "pytest",
  "python -m pytest",
  "dotnet test",
  "go test",
  "cargo test",
  "git status",
  "git diff",
  "git log",
];

function resolveBridgeRoot(): string {
  const fromEnv = process.env.AGY_COPILOT_BRIDGE_ROOT?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  // dist/src/config.js -> bridge root is two levels up
  const moduleDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
  const candidate = path.resolve(moduleDir, "..", "..");
  if (fs.existsSync(path.join(candidate, "package.json"))) {
    return candidate;
  }
  return path.resolve("D:\\ai-connectors");
}

function testCopilotExecutable(candidate: string): boolean {
  if (!candidate || !fs.existsSync(candidate)) return false;
  try {
    const res = spawnSync(candidate, ["--version"], {
      encoding: "utf8",
      timeout: 8000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return res.status === 0 && /copilot/i.test(`${res.stdout ?? ""}\n${res.stderr ?? ""}`);
  } catch {
    return false;
  }
}

export function resolveCopilotCliPath(configuredPath?: string): {
  path: string;
  candidatesChecked: string[];
  verified: boolean;
} {
  const candidates: string[] = [];
  const envPath = process.env.COPILOT_CLI_PATH?.trim();
  if (envPath) candidates.push(envPath);
  if (configuredPath?.trim()) candidates.push(configuredPath.trim());

  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  // Prefer the real standalone GitHub Copilot CLI binary over VS Code's shim.
  candidates.push(path.join(localAppData, "GitHubCopilotCLI", "copilot.exe"));
  candidates.push(path.join(os.homedir(), ".local", "bin", "copilot.exe"));
  candidates.push(path.join(os.homedir(), ".local", "bin", "copilot"));

  try {
    const whereCmd = process.platform === "win32" ? "where.exe" : "which";
    const whereRes = spawnSync(whereCmd, ["copilot"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (whereRes.status === 0 && whereRes.stdout) {
      for (const line of whereRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidates.push(trimmed);
      }
    }
  } catch {
    // ignore lookup failures
  }

  const seen = new Set<string>();
  const uniqueCandidates: string[] = [];
  for (const c of candidates) {
    const normalized = path.normalize(c);
    const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (!seen.has(key)) {
      seen.add(key);
      uniqueCandidates.push(normalized);
    }
  }

  for (const candidate of uniqueCandidates) {
    // Skip extensionless shell scripts on Windows that cannot be spawned directly
    if (process.platform === "win32" && !path.extname(candidate)) continue;
    if (testCopilotExecutable(candidate)) {
      return { path: candidate, candidatesChecked: uniqueCandidates, verified: true };
    }
  }

  return {
    path: uniqueCandidates[0] ?? "copilot",
    candidatesChecked: uniqueCandidates,
    verified: false,
  };
}

let cachedConfig: BridgeConfig | null = null;

export function loadBridgeConfig(forceReload = false): BridgeConfig {
  if (cachedConfig && !forceReload) return cachedConfig;

  const bridgeRoot = resolveBridgeRoot();
  const configFilePath = path.join(bridgeRoot, "config", "bridge.config.json");
  let raw: RawConfigFile = {};

  if (fs.existsSync(configFilePath)) {
    try {
      raw = JSON.parse(fs.readFileSync(configFilePath, "utf8")) as RawConfigFile;
    } catch {
      raw = {};
    }
  }

  const resolvedCli = resolveCopilotCliPath(raw.copilotCliPath);
  const resolvedCodexCli = resolveCodexCliPath(raw.codexCliPath);
  const tasksDir = path.join(bridgeRoot, "tasks");
  const resultsDir = path.join(bridgeRoot, "results");
  const logsDir = path.join(bridgeRoot, "logs");
  const workspacesDir = path.join(bridgeRoot, "workspaces");
  const agentsDir = path.join(bridgeRoot, "agents");
  const messagesDir = path.join(bridgeRoot, "messages");

  for (const dir of [tasksDir, resultsDir, logsDir, workspacesDir, agentsDir, messagesDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const config: BridgeConfig = {
    bridgeRoot,
    tasksDir,
    resultsDir,
    logsDir,
    workspacesDir,
    agentsDir,
    messagesDir,
    copilotCliPath: resolvedCli.path,
    defaultModel: (process.env.COPILOT_DEFAULT_MODEL ?? raw.defaultModel ?? "").trim(),
    defaultMaxAiCredits: Math.max(1, raw.defaultMaxAiCredits ?? 30),
    maxAllowedAiCreditsPerTask: Math.max(30, raw.maxAllowedAiCreditsPerTask ?? 200),
    maxReviewAttempts: Math.max(1, Math.min(10, raw.maxReviewAttempts ?? 3)),
    defaultTaskTimeoutSeconds: Math.max(30, raw.defaultTaskTimeoutSeconds ?? 300),
    maxTaskTimeoutSeconds: Math.max(60, raw.maxTaskTimeoutSeconds ?? 900),
    maxFileSizeBytesForSnapshot: Math.max(1024, raw.maxFileSizeBytesForSnapshot ?? 10 * 1024 * 1024),
    maxSnapshotFiles: Math.max(10, raw.maxSnapshotFiles ?? 5000),
    duplicateWindowSeconds: Math.max(0, raw.duplicateWindowSeconds ?? 120),
    allowedTestCommandPrefixes:
      Array.isArray(raw.allowedTestCommandPrefixes) && raw.allowedTestCommandPrefixes.length > 0
        ? raw.allowedTestCommandPrefixes
        : DEFAULT_ALLOWED_TEST_PREFIXES,
    extraExcludedFilePatterns: Array.isArray(raw.extraExcludedFilePatterns)
      ? raw.extraExcludedFilePatterns
      : [],
    codexCliPath: resolvedCodexCli,
    workerPollSeconds: Math.max(2, Math.min(300, raw.workerPollSeconds ?? 5)),
    workerTaskTimeoutSeconds: Math.max(60, Math.min(7200, raw.workerTaskTimeoutSeconds ?? 1800)),
  };

  cachedConfig = config;
  return config;
}

function resolveCodexCliPath(configuredPath?: string): string {
  const candidates = [
    process.env.CODEX_CLI_PATH?.trim(),
    configuredPath?.trim(),
    path.join(
      process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local"),
      "Programs",
      "codex",
      "codex.exe"
    ),
  ].filter((value): value is string => Boolean(value));
  try {
    const whereCmd = process.platform === "win32" ? "where.exe" : "which";
    const result = spawnSync(whereCmd, ["codex"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    if (result.status === 0 && result.stdout) {
      candidates.push(...result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
    }
  } catch {
    // Keep configured/default candidates when PATH lookup fails.
  }
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const normalized = path.normalize(candidate);
    if (process.platform === "win32" && !path.extname(normalized)) continue;
    const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    if (fs.existsSync(normalized)) return normalized;
  }
  return process.platform === "win32" ? "codex.cmd" : "codex";
}
