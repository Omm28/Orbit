#!/usr/bin/env node
// ──────────────────────────────────────────────────
//  Orbit – MCP server over stdio
//  An MCP client starts this from its own working folder (a home folder,
//  system32), so the server works from the package's folder instead: .env,
//  orbit.policy.json, uploads, screenshots and traces all resolve there.
//  Client config (after npm run build):
//    { "mcpServers": { "orbit": {
//        "command": "node",
//        "args": ["/path/to/Orbit/dist/mcp/stdio.js"],
//        "env": { "GEMINI_API_KEY": "..." } } } }
// ──────────────────────────────────────────────────

import { PACKAGE_ROOT as root } from "./loadEnv";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createOrbitMcpServer } from "./server";
import { logger, logToStderr } from "../utils/logger";
import { startTelemetry } from "../telemetry/setup";

// stdout carries the MCP protocol: every log line must go to stderr.
// (Approval prompts are refused by the server itself: see createOrbitMcpServer.)
logToStderr();

async function main(): Promise<void> {
  // ORBIT_OTEL=true in the client's env: each browse call becomes a trace,
  // sent before its result is returned, since a client may stop the server
  // straight after.
  const telemetry = startTelemetry();
  const server = createOrbitMcpServer({ afterRun: telemetry && ((traceId) => telemetry.flush(traceId)) });
  const transport = new StdioServerTransport();
  // Nobody is left to answer a question: a run that is waiting for one gets a no and ends.
  process.stdin.once("end", () => server.clientGone());
  // The client closed the connection: once a run in progress has finished
  // (so its trace is whole), send what is left and say if it could not go.
  // No process.exit: the process ends by itself once the result is written,
  // as it does without tracing.
  if (telemetry) process.stdin.once("end", () => { void server.idle().then(() => telemetry.shutdown()); });
  await server.connect(transport);
  logger.info(`Orbit MCP server ready on stdio (tool: browse). Files go under ${root}.`);
}

main().catch((err) => {
  logger.error(`MCP server failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
