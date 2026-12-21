import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function parseJsonTool(result: unknown): Record<string, unknown> {
  const r = result as { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  const text = r.content?.[0]?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-repo-"));
  const run = (args: string[]) => {
    const res = spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  };
  run(["init"]);
  run(["config", "user.name", "E2E Tester"]);
  run(["config", "user.email", "e2e@local.invalid"]);
  fs.writeFileSync(
    path.join(dir, "math.js"),
    "export function add(a, b) {\n  return a + b;\n}\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, ".env"),
    "SUPER_SECRET_TOKEN=must_never_be_copied\n",
    "utf8"
  );
  fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n", "utf8");
  fs.writeFileSync(path.join(dir, "README.md"), "# E2E Demo Repo\n", "utf8");
  run(["add", "-A"]);
  run(["commit", "-m", "init e2e repo"]);
  return dir;
}

describe("AGY-Copilot Bridge real E2E via MCP stdio", () => {
  it(
    "covers tool discovery, health/auth, read-only task, coding task + diff + followup, cancellation, and cleanup",
    { timeout: 300_000 },
    async () => {
      const serverEntry = path.resolve("D:\\ai-connectors\\dist\\src\\server.js");
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [serverEntry],
      });

      const client = new Client({ name: "e2e-test-client", version: "1.0.0" });
      await client.connect(transport);

      const tempRepo = initTempGitRepo();
      const createdTaskIds: string[] = [];

      try {
        // 1. Tool discovery
        const toolsResp = await client.listTools();
        const toolNames = toolsResp.tools.map((t) => t.name).sort();
        assert.deepEqual(toolNames, [
          "agent_ack_message",
          "agent_list",
          "agent_receive_messages",
          "agent_register",
          "agent_send_message",
          "cancel_task",
          "cleanup_workspace",
          "copilot_health",
          "delegate_parallel_task",
          "delegate_task",
          "get_task_diff",
          "get_task_result",
          "get_task_status",
          "send_followup",
        ]);

        // 2. Health + auth check
        const healthRes = parseJsonTool(await client.callTool({ name: "copilot_health", arguments: {} }));
        console.error("E2E health:", JSON.stringify(healthRes, null, 2));
        assert.equal(healthRes.status, "healthy", `Expected healthy bridge, got: ${JSON.stringify(healthRes)}`);
        assert.equal((healthRes.auth as { isAuthenticated: boolean }).isAuthenticated, true);

        // 3. Simple delegated read-only task
        const roRes = parseJsonTool(
          await client.callTool({
            name: "delegate_task",
            arguments: {
              projectPath: tempRepo,
              taskDescription:
                "Read math.js and README.md and summarize in 2 sentences what this repository contains. Do not modify any files.",
              priority: "low",
              executionMode: "read_only",
              maxAiCredits: 30,
              waitForCompletion: true,
              allowDuplicate: true,
            },
          })
        );
        const roTaskId = roRes.taskId as string;
        createdTaskIds.push(roTaskId);
        console.error("E2E read-only task:", roTaskId, roRes.status, roRes.engine);

        const roResult = parseJsonTool(
          await client.callTool({ name: "get_task_result", arguments: { taskId: roTaskId } })
        );
        assert.equal(roResult.status, "completed", `Read-only failed: ${JSON.stringify(roResult)}`);
        assert.ok(String(roResult.finalResponse).length > 10);
        assert.deepEqual(roResult.changedFiles, []);

        // 4. Isolated coding task (write)
        const codeRes = parseJsonTool(
          await client.callTool({
            name: "delegate_task",
            arguments: {
              projectPath: tempRepo,
              taskDescription:
                "In math.js, export a new function subtract(a, b) that returns a - b. Keep add(a, b) unchanged. Do not modify README.md.",
              priority: "normal",
              executionMode: "write",
              maxAiCredits: 30,
              waitForCompletion: true,
              allowDuplicate: true,
            },
          })
        );
        const codeTaskId = codeRes.taskId as string;
        createdTaskIds.push(codeTaskId);
        console.error("E2E coding task:", codeTaskId, codeRes.status, codeRes.engine);

        const codeResult = parseJsonTool(
          await client.callTool({ name: "get_task_result", arguments: { taskId: codeTaskId } })
        );
        assert.equal(codeResult.status, "completed", `Coding task failed: ${JSON.stringify(codeResult)}`);
        assert.ok((codeResult.changedFiles as string[]).includes("math.js"));

        // Verify original repo was NOT modified
        const origMath = fs.readFileSync(path.join(tempRepo, "math.js"), "utf8");
        assert.ok(!origMath.includes("subtract"), "Original repo must NOT be modified!");

        // 5. Diff generation
        const diffRes = parseJsonTool(
          await client.callTool({ name: "get_task_diff", arguments: { taskId: codeTaskId } })
        );
        console.error("E2E diff stat:", diffRes.stat);
        assert.ok(String(diffRes.diff).includes("subtract"));

        // 6. AGY review and follow-up in the same persistent session
        const followupRes = parseJsonTool(
          await client.callTool({
            name: "send_followup",
            arguments: {
              taskId: codeTaskId,
              feedback:
                "Review note: please also export a function multiply(a, b) returning a * b in math.js.",
              waitForCompletion: true,
            },
          })
        );
        assert.equal(followupRes.reviewAttempt, 1);
        assert.equal(followupRes.status, "completed", `Followup failed: ${JSON.stringify(followupRes)}`);
        assert.equal(followupRes.sessionId, codeResult.sessionId);

        const diffAfter = parseJsonTool(
          await client.callTool({ name: "get_task_diff", arguments: { taskId: codeTaskId } })
        );
        assert.ok(String(diffAfter.diff).includes("multiply"));
        assert.ok(String(diffAfter.diff).includes("subtract"));

        // 7. Cancellation test (start async task, cancel immediately)
        const cancelStart = parseJsonTool(
          await client.callTool({
            name: "delegate_task",
            arguments: {
              projectPath: tempRepo,
              taskDescription:
                "Write a comprehensive 50-section architecture manual covering every detail of enterprise distributed systems in docs/manual.md.",
              priority: "low",
              executionMode: "write",
              maxAiCredits: 30,
              waitForCompletion: false,
              allowDuplicate: true,
            },
          })
        );
        const cancelTaskId = cancelStart.taskId as string;
        createdTaskIds.push(cancelTaskId);

        // Wait briefly for task to enter running state
        await new Promise((r) => setTimeout(r, 800));
        const cancelRes = parseJsonTool(
          await client.callTool({ name: "cancel_task", arguments: { taskId: cancelTaskId } })
        );
        console.error("E2E cancel:", JSON.stringify(cancelRes));
        const cancelStatus = parseJsonTool(
          await client.callTool({ name: "get_task_status", arguments: { taskId: cancelTaskId } })
        );
        assert.ok(
          ["cancelled", "completed", "failed"].includes(String(cancelStatus.status)),
          `Unexpected status after cancel: ${cancelStatus.status}`
        );

        // 8. Workspace cleanup requires explicit approval
        const unapprovedCleanup = parseJsonTool(
          await client.callTool({
            name: "cleanup_workspace",
            arguments: { taskId: codeTaskId, approved: false },
          })
        );
        assert.equal(unapprovedCleanup.removed, false);

        for (const tid of createdTaskIds) {
          const cleaned = parseJsonTool(
            await client.callTool({
              name: "cleanup_workspace",
              arguments: { taskId: tid, approved: true },
            })
          );
          assert.equal(cleaned.removed, true, `Cleanup failed for ${tid}: ${JSON.stringify(cleaned)}`);
        }
      } finally {
        await client.close();
        fs.rmSync(tempRepo, { recursive: true, force: true });
      }
    }
  );
});
