import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  cleanupIsolatedWorkspace,
  createIsolatedWorkspace,
  detectGitRepository,
  getWorkspaceDiff,
} from "../src/git-workspace.js";
import { generateTaskId } from "../src/store.js";

function run(cmd: string, args: string[], cwd: string) {
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(res.status, 0, `${cmd} ${args.join(" ")} failed: ${res.stderr}`);
}

describe("git-workspace isolation", () => {
  it("snapshots modified + untracked files, excludes .env/ignored, never mutates origin, diffs accurately, and requires approval for cleanup", () => {
    const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bridge-repo-"));
    const taskId = `test-${generateTaskId()}`;
    let wsPath = "";

    try {
      run("git", ["init"], tempRepo);
      run("git", ["config", "user.name", "Test User"], tempRepo);
      run("git", ["config", "user.email", "test@local.invalid"], tempRepo);

      fs.writeFileSync(path.join(tempRepo, ".gitignore"), "ignored.log\n", "utf8");
      fs.writeFileSync(path.join(tempRepo, "app.ts"), "export const x = 1;\n", "utf8");
      fs.writeFileSync(path.join(tempRepo, ".env.example"), "API_URL=http://localhost\n", "utf8");
      run("git", ["add", "-A"], tempRepo);
      run("git", ["commit", "-m", "initial"], tempRepo);

      // Add user uncommitted changes, untracked file, secret file, and ignored file
      fs.writeFileSync(path.join(tempRepo, "app.ts"), "export const x = 2;\n", "utf8");
      fs.writeFileSync(path.join(tempRepo, "untracked.ts"), "export const y = 3;\n", "utf8");
      fs.writeFileSync(path.join(tempRepo, ".env"), "SECRET_KEY=super_secret_value\n", "utf8");
      fs.writeFileSync(path.join(tempRepo, "ignored.log"), "debug line\n", "utf8");

      const originalStatusBefore = spawnSync("git", ["status", "--short"], {
        cwd: tempRepo,
        encoding: "utf8",
      }).stdout;

      const repoMeta = detectGitRepository(tempRepo);
      assert.equal(repoMeta.isGitRepo, true);
      assert.equal(repoMeta.hasUncommittedChanges, true);

      const ws = createIsolatedWorkspace(taskId, tempRepo);
      wsPath = ws.workspacePath;

      // Preserved approved modified + untracked + .env.example
      assert.equal(fs.readFileSync(path.join(wsPath, "app.ts"), "utf8"), "export const x = 2;\n");
      assert.equal(fs.readFileSync(path.join(wsPath, "untracked.ts"), "utf8"), "export const y = 3;\n");
      assert.equal(fs.existsSync(path.join(wsPath, ".env.example")), true);
      assert.ok(ws.modifiedSnapshotFiles.includes("app.ts"));
      assert.ok(ws.untrackedSnapshotFiles.includes("untracked.ts"));

      // Excluded secret & ignored files
      assert.equal(fs.existsSync(path.join(wsPath, ".env")), false);
      assert.equal(fs.existsSync(path.join(wsPath, "ignored.log")), false);

      // No remotes configured in isolated workspace
      const remotes = spawnSync("git", ["remote"], { cwd: wsPath, encoding: "utf8" }).stdout.trim();
      assert.equal(remotes, "");

      // Simulate Copilot edits inside workspace (modify existing + create new file)
      fs.writeFileSync(path.join(wsPath, "app.ts"), "export const x = 42;\n", "utf8");
      fs.writeFileSync(path.join(wsPath, "helper.ts"), "export const double = (n: number) => n * 2;\n", "utf8");

      const diff = getWorkspaceDiff(wsPath);
      assert.ok(diff.changedFiles.includes("app.ts"));
      assert.ok(diff.changedFiles.includes("helper.ts"));
      assert.ok(diff.diff.includes("+export const x = 42;"));
      assert.ok(diff.diff.includes("+export const double = (n: number) => n * 2;"));

      // Original repo MUST be untouched
      assert.equal(fs.readFileSync(path.join(tempRepo, "app.ts"), "utf8"), "export const x = 2;\n");
      assert.equal(fs.existsSync(path.join(tempRepo, "helper.ts")), false);
      const originalStatusAfter = spawnSync("git", ["status", "--short"], {
        cwd: tempRepo,
        encoding: "utf8",
      }).stdout;
      assert.equal(originalStatusAfter, originalStatusBefore);

      // Cleanup requires explicit approval
      const rejected = cleanupIsolatedWorkspace(wsPath, false);
      assert.equal(rejected.removed, false);
      assert.equal(fs.existsSync(wsPath), true);

      const approved = cleanupIsolatedWorkspace(wsPath, true);
      assert.equal(approved.removed, true);
      assert.equal(fs.existsSync(wsPath), false);
    } finally {
      if (wsPath && fs.existsSync(wsPath)) {
        cleanupIsolatedWorkspace(wsPath, true);
      }
      fs.rmSync(tempRepo, { recursive: true, force: true });
    }
  });
});
