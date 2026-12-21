import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SECRET_REGEXES: Array<{ pattern: RegExp; replacement: string }> = [
  // PEM private key blocks
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  // GitHub tokens
  {
    pattern: /\b(gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  // OpenAI / Anthropic / generic sk- tokens
  {
    pattern: /\b(sk-[A-Za-z0-9_-]{16,})\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
  // AWS access keys
  {
    pattern: /\b(AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16})\b/g,
    replacement: "[REDACTED_AWS_KEY]",
  },
  // Bearer tokens in headers/logs
  {
    pattern: /(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
    replacement: "$1[REDACTED_TOKEN]",
  },
  // Authorization basic
  {
    pattern: /(Authorization:\s*Basic\s+)[A-Za-z0-9+/=]{8,}/gi,
    replacement: "$1[REDACTED_BASIC_AUTH]",
  },
  // URLs with embedded credentials
  {
    pattern: /([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi,
    replacement: "$1[REDACTED_PASSWORD]$3",
  },
  // Key/value secret assignments
  {
    pattern:
      /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|CLIENT_SECRET|ACCESS_KEY|AUTH_TOKEN|CONN(?:ECTION)?_?STRING)[A-Z0-9_]*\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
    replacement: "$1[REDACTED]",
  },
];

export function redactSecrets(input: string): string {
  if (!input) return input;
  let output = input;
  for (const { pattern, replacement } of SECRET_REGEXES) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

export function normalizeForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isPathInside(targetPath: string, parentDir: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  if (rel === "") return true;
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return true;
}

const SAFE_ENV_TEMPLATES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
]);

const SECRET_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".pfx",
  ".p12",
  ".jks",
  ".keystore",
  ".ppk",
  ".kdbx",
]);

const SECRET_BASENAMES = new Set([
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".htpasswd",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "credentials",
  "credentials.json",
  "credentials.yaml",
  "credentials.yml",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  ".secrets",
]);

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/\\/g, "/")
    .replace(/[.+^${}()|[\]]/g, "\\$&")
    .replace(/\*\*/g, "__DOUBLE_STAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__DOUBLE_STAR__/g, ".*");
  return new RegExp(`^${escaped}$`, "i");
}

export function isSecretFilePath(relPath: string, extraPatterns: string[] = []): boolean {
  const posix = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const parts = posix.split("/").filter(Boolean);
  const base = (parts[parts.length - 1] ?? "").toLowerCase();

  // Explicitly allow common non-secret env templates
  if (SAFE_ENV_TEMPLATES.has(base)) {
    return false;
  }

  // .env and .env.* files
  if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env")) {
    return true;
  }

  // Sensitive directories
  for (const part of parts.slice(0, -1)) {
    const lower = part.toLowerCase();
    if (lower === ".ssh" || lower === ".aws" || lower === ".gnupg" || lower === ".azure") {
      return true;
    }
  }

  // Exact sensitive filenames
  if (SECRET_BASENAMES.has(base)) {
    return true;
  }

  // SSH key patterns
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\..+)?$/i.test(base)) {
    return true;
  }

  // Certificate/key extensions
  const ext = path.extname(base);
  if (SECRET_EXTENSIONS.has(ext)) {
    return true;
  }

  // Common credential/secret file naming patterns
  if (
    /(service[-_]?account|client[-_]?secret|credentials|private[-_]?key|api[-_]?keys?)/i.test(
      base
    ) &&
    /\.(json|ya?ml|toml|ini|xml|txt|cfg|conf|env)$/i.test(base)
  ) {
    return true;
  }

  // User-configured extra patterns
  for (const pattern of extraPatterns) {
    if (!pattern.trim()) continue;
    const rx = globToRegex(pattern.trim());
    if (rx.test(posix) || rx.test(base)) {
      return true;
    }
  }

  return false;
}

export interface PathValidationResult {
  valid: boolean;
  resolvedPath?: string;
  error?: string;
}

export function validateProjectPath(rawPath: string): PathValidationResult {
  if (!rawPath || typeof rawPath !== "string" || !rawPath.trim()) {
    return { valid: false, error: "projectPath must be a non-empty string." };
  }
  if (rawPath.includes("\0")) {
    return { valid: false, error: "projectPath contains invalid null byte." };
  }

  const trimmed = rawPath.trim();
  if (!path.isAbsolute(trimmed)) {
    return { valid: false, error: `projectPath must be an absolute path: ${trimmed}` };
  }

  const resolved = path.resolve(trimmed);
  const parsed = path.parse(resolved);
  if (normalizeForCompare(resolved) === normalizeForCompare(parsed.root)) {
    return { valid: false, error: `Refusing to operate on filesystem root: ${resolved}` };
  }

  // Block sensitive OS and user credential directories
  const blockedDirs: string[] = [
    path.join(os.homedir(), ".ssh"),
    path.join(os.homedir(), ".aws"),
    path.join(os.homedir(), ".gnupg"),
    path.join(os.homedir(), ".copilot"),
  ];
  if (process.platform === "win32") {
    const winDir = process.env.SystemRoot ?? "C:\\Windows";
    blockedDirs.push(winDir);
    blockedDirs.push("C:\\Program Files");
    blockedDirs.push("C:\\Program Files (x86)");
  }

  for (const blocked of blockedDirs) {
    if (isPathInside(resolved, blocked)) {
      return {
        valid: false,
        error: `Refusing to operate on protected system or credential directory: ${resolved}`,
      };
    }
  }

  if (!fs.existsSync(resolved)) {
    return { valid: false, error: `projectPath does not exist: ${resolved}` };
  }

  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      return { valid: false, error: `projectPath is not a directory: ${resolved}` };
    }
  } catch (err) {
    return {
      valid: false,
      error: `Unable to inspect projectPath: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return { valid: true, resolvedPath: resolved };
}

export type ShellSafetyClass =
  | "safe_read"
  | "allowed_test_build"
  | "requires_approval"
  | "dangerous";

export interface ShellClassification {
  safety: ShellSafetyClass;
  reason: string;
}

const DANGEROUS_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  // Destructive deletion
  { pattern: /\brm\s+-[a-z]*r[a-z]*\b/i, reason: "Recursive file deletion (rm -r)" },
  { pattern: /\bdel\s+\/[a-z]*s\b/i, reason: "Recursive deletion (del /s)" },
  { pattern: /\b(rd|rmdir)\s+\/[a-z]*s\b/i, reason: "Recursive directory deletion (rmdir /s)" },
  {
    pattern: /\b(remove-item|ri|rm)\b.*(-recurse|-r\b)/i,
    reason: "Recursive PowerShell deletion",
  },
  { pattern: /\b(format|diskpart|bcdedit|cipher\s+\/w)\b/i, reason: "Disk/system modification" },
  // Git mutations, history rewrites, remotes
  {
    pattern:
      /\bgit\s+(commit|push|merge|rebase|reset|cherry-pick|revert|clean|tag|remote|submodule|gc|filter-branch|worktree)\b/i,
    reason: "Restricted Git mutation operation",
  },
  { pattern: /\bgit\s+branch\s+-[dD]\b/i, reason: "Git branch deletion" },
  { pattern: /\bgit\s+stash\s+(drop|clear)\b/i, reason: "Git stash deletion" },
  { pattern: /\bgit\s+checkout\s+--\s+/i, reason: "Destructive git checkout discard" },
  { pattern: /\bgit\s+restore\b/i, reason: "Destructive git restore" },
  // Deployment & publishing
  {
    pattern:
      /\b(npm|pnpm|yarn)\s+publish\b|\bdocker\s+push\b|\bkubectl\s+(apply|delete|patch|scale)\b|\bterraform\s+(apply|destroy)\b|\bhelm\s+(install|upgrade|uninstall)\b|\bvercel\b.*--prod\b|\bnetlify\s+deploy\b|\bgh\s+(pr\s+merge|release|repo\s+delete)\b/i,
    reason: "Deployment, publish, or release command",
  },
  // Privilege escalation & system modification
  {
    pattern:
      /\b(sudo|runas|set-executionpolicy|reg\s+(add|delete)|sc\s+(create|delete|stop)|net\s+user|icacls|takeown|schtasks)\b/i,
    reason: "Privilege escalation or system configuration command",
  },
  // Download-and-execute
  {
    pattern: /\b(curl|wget|iwr|invoke-webrequest)\b.*\|\s*(sh|bash|pwsh|powershell|iex)\b/i,
    reason: "Remote script download-and-execute",
  },
  { pattern: /\b(iex|invoke-expression)\b/i, reason: "Dynamic code execution (Invoke-Expression)" },
  // Secret/env inspection
  {
    pattern:
      /\b(printenv|get-childitem\s+env:|gci\s+env:|dir\s+env:)\b|(?:^|[\s;&|])set(?:\s*$|\s*\|)/i,
    reason: "Environment variable inspection may expose secrets",
  },
  {
    pattern: /\b(cat|type|get-content|gc|more|less|head|tail)\b.*\.env\b/i,
    reason: "Reading .env file via shell command",
  },
  {
    pattern: /(\.ssh|\.aws|\.gnupg|id_rsa|id_ed25519|\.git-credentials)/i,
    reason: "Accessing credential directory or key file",
  },
];

const SAFE_READ_PATTERNS: RegExp[] = [
  /^(ls|dir|pwd|whoami|echo|get-location|gl|get-childitem|gci|select-string|findstr|rg|where\.exe|which|node\s+-v|npm\s+-v|git\s+status|git\s+diff|git\s+log|git\s+show|git\s+rev-parse|git\s+branch\s*$)(\s|$)/i,
];

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    const next = command[i + 1];

    if (quote) {
      current += ch;
      if (ch === quote && command[i - 1] !== "\\") {
        quote = null;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }

    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i++;
      continue;
    }

    if (ch === ";" || ch === "|" || ch === "\n" || ch === "\r") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }

    current += ch;
  }

  if (current.trim()) segments.push(current.trim());
  return segments;
}

export function classifyShellCommand(
  commandText: string,
  allowedTestPrefixes: string[]
): ShellClassification {
  const trimmed = commandText.trim();
  if (!trimmed) {
    return { safety: "requires_approval", reason: "Empty shell command" };
  }

  // First check whole command for cross-pipe dangerous patterns (e.g. curl | bash)
  for (const { pattern, reason } of DANGEROUS_PATTERNS) {
    if (pattern.test(trimmed)) {
      return { safety: "dangerous", reason };
    }
  }

  // Block file write redirections in shell commands unless explicitly approved
  if (/(^|[^<>])>{1,2}\s*[^\s&]/.test(trimmed)) {
    return {
      safety: "requires_approval",
      reason: "Shell command redirects output to a file",
    };
  }

  const segments = splitShellSegments(trimmed);
  if (segments.length === 0) {
    return { safety: "requires_approval", reason: "No runnable command segments found" };
  }

  let hasTestBuild = false;
  for (const seg of segments) {
    const segLower = seg.toLowerCase();

    const isSafeRead = SAFE_READ_PATTERNS.some((rx) => rx.test(seg));
    if (isSafeRead) {
      continue;
    }

    const isAllowedTest = allowedTestPrefixes.some((prefix) => {
      const p = prefix.trim().toLowerCase();
      return segLower === p || segLower.startsWith(`${p} `);
    });
    if (isAllowedTest) {
      hasTestBuild = true;
      continue;
    }

    return {
      safety: "requires_approval",
      reason: `Command segment is not in allowlist: ${redactSecrets(seg).slice(0, 80)}`,
    };
  }

  return hasTestBuild
    ? { safety: "allowed_test_build", reason: "Matched allowed test/build command prefix" }
    : { safety: "safe_read", reason: "Matched safe read-only command" };
}

export function estimateAiCredits(
  prompt: string,
  mode: "read_only" | "write" | "write_with_tests",
  priority: "low" | "normal" | "high"
): number {
  const promptFactor = Math.min(12, Math.ceil(prompt.length / 400));
  const modeBase = mode === "read_only" ? 4 : mode === "write" ? 10 : 15;
  const priorityBonus = priority === "high" ? 5 : priority === "low" ? 0 : 2;
  return modeBase + promptFactor + priorityBonus;
}
