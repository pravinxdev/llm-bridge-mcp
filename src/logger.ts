import fs from "node:fs";
import path from "node:path";
import { loadBridgeConfig } from "./config.js";
import { redactSecrets } from "./security.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

function writeStderr(level: LogLevel, message: string, meta?: unknown): void {
  const ts = new Date().toISOString();
  const safeMessage = redactSecrets(message);
  let safeMeta = "";
  if (meta !== undefined) {
    try {
      safeMeta = " " + redactSecrets(JSON.stringify(meta));
    } catch {
      safeMeta = " [unserializable_meta]";
    }
  }
  const line = `[${ts}] [${level.toUpperCase()}] [agy-copilot-bridge] ${safeMessage}${safeMeta}\n`;
  // Strictly write to stderr only; stdout is reserved for MCP JSON-RPC frames.
  process.stderr.write(line);

  try {
    const config = loadBridgeConfig();
    const logPath = path.join(config.logsDir, "bridge.log");
    fs.appendFileSync(logPath, line, "utf8");
  } catch {
    // Never throw from logger
  }
}

export function appendTaskLog(taskId: string, line: string): void {
  try {
    const config = loadBridgeConfig();
    const safeTaskId = taskId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const logPath = path.join(config.logsDir, `task-${safeTaskId}.log`);
    const ts = new Date().toISOString();
    fs.appendFileSync(logPath, `[${ts}] ${redactSecrets(line)}\n`, "utf8");
  } catch {
    // Never throw from logger
  }
}

export const logger = {
  debug: (message: string, meta?: unknown) => {
    if (process.env.AGY_BRIDGE_DEBUG === "1") {
      writeStderr("debug", message, meta);
    }
  },
  info: (message: string, meta?: unknown) => writeStderr("info", message, meta),
  warn: (message: string, meta?: unknown) => writeStderr("warn", message, meta),
  error: (message: string, meta?: unknown) => writeStderr("error", message, meta),
};
