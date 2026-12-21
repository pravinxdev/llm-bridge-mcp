import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadBridgeConfig } from "./config.js";
import { isPathInside, isSecretFilePath, redactSecrets } from "./security.js";
import type { WorkspaceInfo } from "./store.js";

function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 30000
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

export interface RepoMetadata {
  isGitRepo: boolean;
  repoRoot: string;
  branch: string;
  headCommit: string | null;
  hasUncommittedChanges: boolean;
  statusShort: string;
}

export function detectGitRepository(projectPath: string): RepoMetadata {
  const topRes = runGit(projectPath, ["rev-parse", "--show-toplevel"]);
  if (topRes.status !== 0 || !topRes.stdout.trim()) {
    return {
      isGitRepo: false,
      repoRoot: path.resolve(projectPath),
      branch: "",
      headCommit: null,
      hasUncommittedChanges: false,
      statusShort: "",
    };
  }

  const repoRoot = path.resolve(topRes.stdout.trim());
  const branchRes = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const headRes = runGit(repoRoot, ["rev-parse", "HEAD"]);
  const statusRes = runGit(repoRoot, ["status", "--short"]);

  const branch = branchRes.status === 0 ? branchRes.stdout.trim() : "(unborn)";
  const headCommit = headRes.status === 0 ? headRes.stdout.trim() : null;
  const statusShort = statusRes.status === 0 ? statusRes.stdout.trim() : "";

  return {
    isGitRepo: true,
    repoRoot,
    branch,
    headCommit,
    hasUncommittedChanges: statusShort.length > 0,
    statusShort,
  };
}

function listCandidateFilesForSnapshot(repoRoot: string): {
  files: string[];
  modifiedSet: Set<string>;
  untrackedSet: Set<string>;
} {
  // git ls-files --cached --others --exclude-standard returns tracked + non-ignored untracked files,
  // automatically respecting .gitignore and .git/info/exclude.
  const lsRes = runGit(repoRoot, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
  if (lsRes.status !== 0) {
    throw new Error(`Failed to list Git files in ${repoRoot}: ${lsRes.stderr.trim()}`);
  }

  const untrackedRes = runGit(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const modifiedRes = runGit(repoRoot, ["diff", "--name-only", "-z"]);
  const stagedRes = runGit(repoRoot, ["diff", "--cached", "--name-only", "-z"]);

  const splitNull = (s: string) =>
    s
      .split("\0")
      .map((f) => f.trim())
      .filter(Boolean);

  const allFiles = Array.from(new Set(splitNull(lsRes.stdout)));
  const untrackedSet = new Set(splitNull(untrackedRes.stdout));
  const modifiedSet = new Set([
    ...splitNull(modifiedRes.stdout),
    ...splitNull(stagedRes.stdout),
  ]);

  return { files: allFiles, modifiedSet, untrackedSet };
}

/**
 * Creates a completely isolated snapshot repository under D:\ai-connectors\workspaces\<taskId>.
 * The original repository (including its .git metadata, working tree, and index) is NEVER modified.
 * Approved modified and untracked files are preserved; .env, secrets, credentials, and ignored files are excluded.
 */
export function createIsolatedWorkspace(
  taskId: string,
  projectPath: string,
  options?: { readOnly?: boolean }
): WorkspaceInfo {
  const config = loadBridgeConfig();
  const repo = detectGitRepository(projectPath);
  if (!repo.isGitRepo) {
    throw new Error(
      `Project path is not inside a Git repository: ${path.resolve(projectPath)}`
    );
  }

  const workspacePath = path.join(config.workspacesDir, taskId);
  if (fs.existsSync(workspacePath)) {
    throw new Error(`Workspace directory already exists: ${workspacePath}`);
  }
  fs.mkdirSync(workspacePath, { recursive: true });

  const { files, modifiedSet, untrackedSet } = listCandidateFilesForSnapshot(repo.repoRoot);

  const excludedSecretFiles: string[] = [];
  const excludedOversizedFiles: string[] = [];
  const modifiedSnapshotFiles: string[] = [];
  const untrackedSnapshotFiles: string[] = [];
  let copiedFilesCount = 0;

  for (const relPosix of files) {
    if (copiedFilesCount >= config.maxSnapshotFiles) {
      throw new Error(
        `Snapshot file limit exceeded (${config.maxSnapshotFiles} files). Narrow the repository or adjust config.`
      );
    }

    if (isSecretFilePath(relPosix, config.extraExcludedFilePatterns)) {
      excludedSecretFiles.push(relPosix);
      continue;
    }

    const srcPath = path.resolve(repo.repoRoot, relPosix);
    if (!isPathInside(srcPath, repo.repoRoot)) {
      continue;
    }

    if (!fs.existsSync(srcPath)) {
      // Tracked file deleted in working tree — preserve deletion by omitting it from snapshot.
      continue;
    }

    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(srcPath);
    } catch {
      continue;
    }

    // Skip symlinks/junctions to prevent escaping the repository boundary.
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      continue;
    }

    if (lstat.size > config.maxFileSizeBytesForSnapshot) {
      excludedOversizedFiles.push(relPosix);
      continue;
    }

    const destPath = path.resolve(workspacePath, relPosix);
    if (!isPathInside(destPath, workspacePath)) {
      continue;
    }

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(srcPath, destPath);
    copiedFilesCount++;

    if (modifiedSet.has(relPosix)) modifiedSnapshotFiles.push(relPosix);
    if (untrackedSet.has(relPosix)) untrackedSnapshotFiles.push(relPosix);
  }

  // Initialize an isolated local Git repo with NO remotes so diffs are exact and pushes are impossible.
  const initRes = runGit(workspacePath, ["init"]);
  if (initRes.status !== 0) {
    throw new Error(`Failed to initialize snapshot Git repo: ${initRes.stderr.trim()}`);
  }

  runGit(workspacePath, ["config", "user.name", "AGY-Copilot Bridge"]);
  runGit(workspacePath, ["config", "user.email", "bridge@local.invalid"]);
  runGit(workspacePath, ["config", "core.autocrlf", "false"]);

  let baseCommit: string | null = null;
  if (copiedFilesCount > 0) {
    const addRes = runGit(workspacePath, ["add", "-A"]);
    if (addRes.status !== 0) {
      throw new Error(`Failed to stage baseline snapshot: ${addRes.stderr.trim()}`);
    }
    const commitRes = runGit(workspacePath, [
      "commit",
      "--no-verify",
      "-m",
      `AGY-Copilot baseline snapshot (${options?.readOnly ? "read-only" : "isolated"})`,
    ]);
    if (commitRes.status !== 0) {
      throw new Error(`Failed to commit baseline snapshot: ${commitRes.stderr.trim()}`);
    }
    const headRes = runGit(workspacePath, ["rev-parse", "HEAD"]);
    baseCommit = headRes.status === 0 ? headRes.stdout.trim() : null;
  } else {
    const emptyCommitRes = runGit(workspacePath, [
      "commit",
      "--allow-empty",
      "--no-verify",
      "-m",
      "AGY-Copilot empty baseline snapshot",
    ]);
    if (emptyCommitRes.status === 0) {
      const headRes = runGit(workspacePath, ["rev-parse", "HEAD"]);
      baseCommit = headRes.status === 0 ? headRes.stdout.trim() : null;
    }
  }

  return {
    isolated: true,
    repoRoot: repo.repoRoot,
    workspacePath,
    baseBranch: repo.branch,
    baseCommit,
    copiedFilesCount,
    modifiedSnapshotFiles,
    untrackedSnapshotFiles,
    excludedSecretFiles,
    excludedOversizedFiles,
    cleanedUp: false,
  };
}

export interface WorkspaceDiffResult {
  changedFiles: string[];
  statusShort: string;
  stat: string;
  diff: string;
  truncated: boolean;
}

export function getWorkspaceDiff(
  workspacePath: string,
  maxDiffChars = 120_000
): WorkspaceDiffResult {
  if (!fs.existsSync(workspacePath)) {
    return {
      changedFiles: [],
      statusShort: "",
      stat: "",
      diff: "[Workspace directory no longer exists or was cleaned up]",
      truncated: false,
    };
  }

  const statusRes = runGit(workspacePath, ["status", "--short"]);
  const statRes = runGit(workspacePath, ["diff", "--stat", "HEAD"]);
  const trackedDiffRes = runGit(workspacePath, ["diff", "HEAD"]);
  const trackedNamesRes = runGit(workspacePath, ["diff", "--name-only", "HEAD"]);
  const untrackedRes = runGit(workspacePath, ["ls-files", "--others", "--exclude-standard"]);

  const trackedFiles = trackedNamesRes.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const untrackedFiles = untrackedRes.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const changedFiles = Array.from(new Set([...trackedFiles, ...untrackedFiles]));
  const diffParts: string[] = [];

  if (trackedDiffRes.stdout.trim()) {
    diffParts.push(trackedDiffRes.stdout.trimEnd());
  }

  // Include newly created untracked files as unified diff against /dev/null without mutating index.
  for (const rel of untrackedFiles) {
    if (isSecretFilePath(rel)) {
      diffParts.push(`--- /dev/null\n+++ b/${rel}\n@@ secret file omitted from diff @@`);
      continue;
    }
    const noIdxRes = runGit(workspacePath, ["diff", "--no-index", "--", "/dev/null", rel]);
    // git diff --no-index exits with 1 when differences exist, which is expected.
    if (noIdxRes.stdout.trim()) {
      diffParts.push(noIdxRes.stdout.trimEnd());
    }
  }

  const rawDiff = redactSecrets(diffParts.join("\n\n"));
  const truncated = rawDiff.length > maxDiffChars;
  const diff = truncated
    ? `${rawDiff.slice(0, maxDiffChars)}\n\n... [DIFF TRUNCATED at ${maxDiffChars} characters]`
    : rawDiff;

  return {
    changedFiles,
    statusShort: statusRes.stdout.trim(),
    stat: statRes.stdout.trim(),
    diff,
    truncated,
  };
}

export function cleanupIsolatedWorkspace(
  workspacePath: string,
  approved: boolean
): { removed: boolean; reason: string } {
  if (!approved) {
    return {
      removed: false,
      reason: "Cleanup rejected: explicit approval (approved: true) is required before deleting a workspace.",
    };
  }

  const config = loadBridgeConfig();
  const resolved = path.resolve(workspacePath);
  const workspacesRoot = path.resolve(config.workspacesDir);

  if (!isPathInside(resolved, workspacesRoot) || resolved.toLowerCase() === workspacesRoot.toLowerCase()) {
    return {
      removed: false,
      reason: `Refusing to delete path outside bridge workspaces directory: ${resolved}`,
    };
  }

  if (!fs.existsSync(resolved)) {
    return { removed: true, reason: "Workspace directory was already absent." };
  }

  fs.rmSync(resolved, { recursive: true, force: true });
  return { removed: true, reason: `Removed isolated workspace: ${resolved}` };
}
