import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { loadBridgeConfig } from "./config.js";
import {
  acknowledgeAgentMessage,
  receiveAgentMessages,
  registerAgent,
  sendAgentMessage,
  type AgentMessage,
} from "./agent-bus.js";
import { redactSecrets } from "./security.js";
import { logger } from "./logger.js";

interface CodexTaskRequest {
  projectPath?: string;
  taskDescription?: string;
  executionMode?: "read_only" | "write" | "write_with_tests";
  priority?: "low" | "normal" | "high";
  model?: string;
}

const AGENT_ID = "codex";
let stopping = false;
let activeTask: string | null = null;

function parseRequest(message: AgentMessage): CodexTaskRequest {
  try {
    const parsed = JSON.parse(message.content) as CodexTaskRequest;
    if (parsed && typeof parsed === "object" && parsed.taskDescription) return parsed;
  } catch {
    // Plain text messages are accepted as task descriptions below.
  }
  return { taskDescription: message.content };
}

function validateRequest(message: AgentMessage, request: CodexTaskRequest): { projectPath: string; taskDescription: string } {
  const projectPath = request.projectPath?.trim();
  const taskDescription = request.taskDescription?.trim();
  if (!projectPath || !path.isAbsolute(projectPath) || !fs.existsSync(projectPath)) {
    throw new Error(`Task ${message.messageId} must include an existing absolute projectPath.`);
  }
  if (!taskDescription) throw new Error(`Task ${message.messageId} has no taskDescription.`);
  return { projectPath: path.resolve(projectPath), taskDescription };
}

function runCodex(request: CodexTaskRequest, task: { projectPath: string; taskDescription: string }): Promise<string> {
  const config = loadBridgeConfig();
  const outputPath = path.join(config.logsDir, `codex-worker-${Date.now()}.txt`);
  const prompt = [
    "You are Codex running as an autonomous worker in the Multi-Agent Bridge.",
    "Complete the assigned task without waiting for a human. Inspect files before editing and preserve unrelated work.",
    "Use the multi-agent-bridge MCP tools when you need to ask another agent a question or report an important status.",
    `Execution mode: ${request.executionMode ?? "write_with_tests"}.`,
    `Task: ${task.taskDescription}`,
    "At the end, provide a concise summary of changes, tests, questions, and remaining risks.",
  ].join("\n");
  const args = [
    "-a",
    "never",
    "exec",
    "--json",
    "--subagents",
    "--sandbox",
    request.executionMode === "read_only" ? "read-only" : "workspace-write",
    "--cd",
    task.projectPath,
  ];
  if (request.model) args.push("--model", request.model);
  args.push("--output-last-message", outputPath, prompt);

  let command = config.codexCliPath;
  let commandArgs = args;
  if (process.platform === "win32" && /\.cmd$/i.test(command)) {
    const cliScript = path.join(path.dirname(command), "node_modules", "@openai", "codex", "bin", "codex.js");
    if (fs.existsSync(cliScript)) {
      command = process.execPath;
      commandArgs = [cliScript, ...args];
    }
  }

  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArgs, {
      cwd: task.projectPath,
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Codex worker timed out after ${config.workerTaskTimeoutSeconds} seconds.`));
    }, config.workerTaskTimeoutSeconds * 1000);
    timer.unref();
    child.stdout?.on("data", (data) => (stdout += data.toString()));
    child.stderr?.on("data", (data) => (stderr += data.toString()));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const fileResponse = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8").trim() : "";
      const response = fileResponse || stdout.trim();
      if (code !== 0) {
        reject(new Error(redactSecrets(stderr.trim() || response || `Codex exited with code ${code}`)));
      } else {
        resolve(redactSecrets(response).slice(0, 45_000));
      }
    });
  });
}

async function processTask(message: AgentMessage): Promise<void> {
  const request = parseRequest(message);
  try {
    const task = validateRequest(message, request);
    activeTask = message.messageId;
    const response = await runCodex(request, task);
    sendAgentMessage({
      fromAgentId: AGENT_ID,
      toAgentId: message.fromAgentId,
      kind: "result",
      priority: request.priority ?? "normal",
      subject: `Codex completed: ${message.subject}`,
      content: response || "Codex completed without a final response.",
      correlationId: message.correlationId ?? message.messageId,
      replyToMessageId: message.messageId,
    });
    acknowledgeAgentMessage(AGENT_ID, message.messageId);
  } catch (error) {
    const failure = redactSecrets(error instanceof Error ? error.message : String(error));
    try {
      sendAgentMessage({
        fromAgentId: AGENT_ID,
        toAgentId: message.fromAgentId,
        kind: "result",
        priority: "high",
        subject: `Codex failed: ${message.subject}`,
        content: JSON.stringify({ messageId: message.messageId, status: "failed", error: failure }),
        correlationId: message.correlationId ?? message.messageId,
        replyToMessageId: message.messageId,
      });
      acknowledgeAgentMessage(AGENT_ID, message.messageId);
    } catch (sendError) {
      logger.error("Codex worker could not publish failure", { error: String(sendError) });
    }
  } finally {
    activeTask = null;
  }
}

async function main(): Promise<void> {
  const config = loadBridgeConfig();
  registerAgent({
    agentId: AGENT_ID,
    displayName: "Codex Autonomous Worker",
    provider: "codex",
    role: "subordinate",
    capabilities: ["coding", "analysis", "review", "autonomous-worker", "subagents"],
  });
  logger.info("Codex worker started", { pollSeconds: config.workerPollSeconds, cliPath: config.codexCliPath });
  process.on("SIGINT", () => (stopping = true));
  process.on("SIGTERM", () => (stopping = true));
  while (!stopping) {
    if (!activeTask) {
      const messages = receiveAgentMessages(AGENT_ID, 1).filter((message) => message.kind === "task");
      if (messages[0]) await processTask(messages[0]);
    }
    if (!stopping) await new Promise((resolve) => setTimeout(resolve, config.workerPollSeconds * 1000));
  }
  logger.info("Codex worker stopped");
}

main().catch((error) => {
  logger.error("Codex worker crashed", { error: redactSecrets(error instanceof Error ? error.message : String(error)) });
  process.exit(1);
});
