import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  acknowledgeAgentMessage,
  listAgents,
  receiveAgentMessages,
  registerAgent,
  sendAgentMessage,
} from "../src/agent-bus.js";

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "multi-agent-bus-"));
process.env.AGY_COPILOT_BRIDGE_ROOT = testRoot;

describe("agent message bus", () => {
  beforeEach(() => {
    for (const dir of ["agents", "messages", "tasks", "results", "logs", "workspaces"]) {
      fs.rmSync(path.join(testRoot, dir), { recursive: true, force: true });
      fs.mkdirSync(path.join(testRoot, dir), { recursive: true });
    }
  });

  after(() => fs.rmSync(testRoot, { recursive: true, force: true }));

  it("registers agents and supports two-way addressed messages", () => {
    registerAgent({ agentId: "primary", displayName: "Primary AI", provider: "antigravity", role: "primary" });
    registerAgent({ agentId: "worker", displayName: "Worker AI", provider: "copilot", role: "subordinate" });

    const task = sendAgentMessage({
      fromAgentId: "primary",
      toAgentId: "worker",
      kind: "task",
      priority: "high",
      subject: "Implement feature",
      content: "Add the requested implementation and report test results.",
    });
    const received = receiveAgentMessages("worker");
    assert.equal(received.length, 1);
    assert.equal(received[0]?.messageId, task.messageId);
    assert.equal(received[0]?.deliveredAt !== undefined, true);

    acknowledgeAgentMessage("worker", task.messageId);
    assert.equal(receiveAgentMessages("worker").length, 0);

    const answer = sendAgentMessage({
      fromAgentId: "worker",
      toAgentId: "primary",
      kind: "result",
      priority: "normal",
      subject: "Feature complete",
      content: "Implementation complete; tests passed.",
      correlationId: task.messageId,
    });
    assert.equal(receiveAgentMessages("primary")[0]?.messageId, answer.messageId);
    assert.equal(listAgents().length, 2);
  });

  it("rejects messages from unknown agents", () => {
    registerAgent({ agentId: "primary", displayName: "Primary AI", provider: "codex", role: "primary" });
    assert.throws(
      () => sendAgentMessage({
        fromAgentId: "unknown",
        toAgentId: "primary",
        kind: "question",
        priority: "normal",
        subject: "Question",
        content: "Are you available?",
      }),
      /not registered/
    );
  });
});
