#!/usr/bin/env node
// ──────────────────────────────────────────────────
//  Orbit – MCP server over stdio
//  Add to an MCP client, e.g. Claude Desktop's config:
//    { "mcpServers": { "orbit": { "command": "npx", "args": ["orbit-mcp"] } } }
// ──────────────────────────────────────────────────

import "dotenv/config";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createOrbitMcpServer } from "./server";
import { logger, logToStderr } from "../utils/logger";

// stdout carries the MCP protocol: every log line must go to stderr.
logToStderr();
// There is no one to answer approval prompts, so blocked actions are refused.
process.env.NON_INTERACTIVE = "true";

async function main(): Promise<void> {
  const server = createOrbitMcpServer();
  await server.connect(new StdioServerTransport());
  logger.info("Orbit MCP server ready on stdio (tool: browse).");
}

main().catch((err) => {
  logger.error(`MCP server failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
