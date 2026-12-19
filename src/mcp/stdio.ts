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
  // ORBIT_OTEL=true in the client's env: each browse call becomes a trace.
  // Spans are sent every second, so a call's trace is out soon after it ends.
  startTelemetry();
  const server = createOrbitMcpServer();
  await server.connect(new StdioServerTransport());
  logger.info(`Orbit MCP server ready on stdio (tool: browse). Files go under ${root}.`);
}

main().catch((err) => {
  logger.error(`MCP server failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
