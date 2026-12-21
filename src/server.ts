import util from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CopilotBridgeManager } from "./copilot-runner.js";
import { registerBridgeTools } from "./tools.js";
import { logger } from "./logger.js";

// Extra protocol safeguard: redirect console.log/info/warn/debug to stderr so
// accidental library logging can never corrupt the MCP stdio JSON-RPC stream.
const redirectToStderr = (...args: unknown[]) => {
  process.stderr.write(`${util.format(...args)}\n`);
};
console.log = redirectToStderr;
console.info = redirectToStderr;
console.warn = redirectToStderr;
console.debug = redirectToStderr;

async function main(): Promise<void> {
  const manager = new CopilotBridgeManager();

  const server = new McpServer(
    {
      name: "agy-copilot-bridge",
      version: "1.0.0",
    },
    {
      instructions: [
        "Multi-Agent Bridge: Register any MCP-capable AI client and use the agent message tools for two-way communication, task delegation, results, questions, and status updates.",
        "Routing: AGY handles architecture, complex business logic, critical security decisions, final integration, and final review. Delegate unit tests, documentation, boilerplate, independent modules, small bug fixes, refactoring, and repetitive tasks.",
        "Autonomous review loop: delegate_task -> get_task_status -> get_task_result + get_task_diff -> AGY reviews correctness/security/standards -> send_followup (max 3 attempts) -> verify tests -> report completion -> cleanup_workspace (with approved=true after review/approval).",
        "Never auto-commit, push, merge, deploy, or bypass restricted permissions. The message bus coordinates agents; it does not execute or impersonate other AI clients.",
      ].join("\n"),
    }
  );

  registerBridgeTools(server, manager);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("AGY-Copilot Bridge MCP server connected over stdio");

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info("Shutting down AGY-Copilot Bridge", { signal });
    try {
      await manager.shutdown();
      await server.close();
    } catch (err) {
      logger.error("Error during shutdown", {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.stdin.on("end", () => void shutdown("stdin_end"));
}

main().catch((err) => {
  logger.error("Fatal error in MCP server", {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
