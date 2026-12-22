import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadBridgeConfig } from "./config.js";
import { listAgents, listAgentMessages } from "./agent-bus.js";
import { listTasks } from "./store.js";
import { redactSecrets } from "./security.js";

const portArgumentIndex = process.argv.indexOf("--port");
const port = Number(portArgumentIndex >= 0 ? process.argv[portArgumentIndex + 1] : (process.env.BRIDGE_DASHBOARD_PORT ?? 4242));
const host = process.env.BRIDGE_DASHBOARD_HOST ?? "127.0.0.1";
const root = path.dirname(fileURLToPath(import.meta.url));
const staticRoot = path.resolve(root, "../../dashboard");

function json(res: http.ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

function workerState(): { running: boolean; pid: number | null } {
  const pidPath = path.join(loadBridgeConfig().bridgeRoot, "codex-worker.pid");
  if (!fs.existsSync(pidPath)) return { running: false, pid: null };
  const pid = Number(fs.readFileSync(pidPath, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) return { running: false, pid: null };
  try {
    process.kill(pid, 0);
    return { running: true, pid };
  } catch {
    return { running: false, pid };
  }
}

function overview() {
  const tasks = listTasks();
  return {
    generatedAt: new Date().toISOString(),
    agents: listAgents(),
    worker: workerState(),
    counts: {
      active: tasks.filter((task) => ["queued", "preparing_workspace", "running"].includes(task.status)).length,
      completed: tasks.filter((task) => task.status === "completed").length,
      failed: tasks.filter((task) => ["failed", "timed_out", "credit_limit_exceeded"].includes(task.status)).length,
      cancelled: tasks.filter((task) => task.status === "cancelled").length,
    },
    recentTasks: tasks.slice(0, 20).map((task) => ({
      taskId: task.taskId,
      status: task.status,
      engine: task.engine,
      mode: task.mode,
      priority: task.priority,
      prompt: redactSecrets(task.prompt).slice(0, 240),
      progress: task.progress,
      changedFiles: task.changedFiles.length,
      errors: task.errors.map(redactSecrets).slice(-3),
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      completedAt: task.completedAt ?? null,
    })),
  };
}

function taskDetail(taskId: string) {
  const task = listTasks().find((item) => item.taskId === taskId);
  if (!task) return null;
  return {
    ...task,
    prompt: redactSecrets(task.prompt),
    finalResponse: redactSecrets(task.finalResponse),
    errors: task.errors.map(redactSecrets),
    warnings: task.warnings.map(redactSecrets),
    turns: task.turns.map((turn) => ({ ...turn, responseText: turn.responseText ? redactSecrets(turn.responseText) : turn.responseText })),
  };
}

function contentType(filePath: string): string {
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  if (filePath.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  return "application/octet-stream";
}

const clients = new Set<http.ServerResponse>();
const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://${host}:${port}`);
  if (req.method === "GET" && url.pathname === "/api/overview") return json(res, 200, overview());
  if (req.method === "GET" && url.pathname === "/api/agents") return json(res, 200, listAgents());
  if (req.method === "GET" && url.pathname === "/api/messages") return json(res, 200, listAgentMessages());
  if (req.method === "GET" && url.pathname === "/api/tasks") return json(res, 200, overview().recentTasks);
  if (req.method === "GET" && url.pathname.startsWith("/api/tasks/")) {
    const task = taskDetail(decodeURIComponent(url.pathname.slice("/api/tasks/".length)));
    return task ? json(res, 200, task) : json(res, 404, { error: "Task not found" });
  }
  if (req.method === "GET" && url.pathname === "/api/events") {
    res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", Connection: "keep-alive", "Access-Control-Allow-Origin": "*" });
    res.write(`data: ${JSON.stringify(overview())}\n\n`);
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }
  const relative = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\//, "");
  const filePath = path.resolve(staticRoot, relative);
  if (!filePath.startsWith(`${staticRoot}${path.sep}`) && filePath !== staticRoot) return json(res, 403, { error: "Forbidden" });
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return json(res, 404, { error: "Not found" });
  res.writeHead(200, { "Content-Type": contentType(filePath), "Cache-Control": "no-store" });
  fs.createReadStream(filePath).pipe(res);
});

setInterval(() => {
  const payload = `data: ${JSON.stringify(overview())}\n\n`;
  for (const client of clients) client.write(payload);
}, 2000).unref();

server.listen(port, host, () => console.error(`Multi-Agent dashboard: http://${host}:${port}`));

process.on("SIGINT", () => server.close(() => process.exit(0)));
process.on("SIGTERM", () => server.close(() => process.exit(0)));

// Keep the import explicit so bundlers and static analysis do not remove the
// process dependency used by the optional future worker-control endpoints.
void spawn;
