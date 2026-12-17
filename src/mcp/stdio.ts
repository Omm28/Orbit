#!/usr/bin/env node
// ──────────────────────────────────────────────────
//  Orbit – MCP server over stdio
//  An MCP client starts this from its own working folder, so Orbit's files
//  (.env, orbit.policy.json, screenshots, traces) are looked up next to the
//  package instead. Client config (after npm run build):
//    { "mcpServers": { "orbit": {
//        "command": "node",
//        "args": ["/path/to/Orbit/dist/mcp/stdio.js"],
//        "env": { "GEMINI_API_KEY": "..." } } } }
// ──────────────────────────────────────────────────

import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createOrbitMcpServer } from "./server";
import { logger, logToStderr } from "../utils/logger";

const root = path.resolve(__dirname, "../..");
// Settings from the client's config win; then .env in the working folder,
// then .env next to the package (dotenv never overwrites a set variable).
dotenv.config({ quiet: true });
dotenv.config({ path: path.join(root, ".env"), quiet: true });

const defaults: Record<string, string> = {
  SCREENSHOTS_DIR: path.join(root, "screenshots"),
  ORBIT_TRACE_DIR: path.join(root, "traces"),
  VIDEO_DIR:       path.join(root, "recordings"),
  DOWNLOAD_DIR:    path.join(root, "downloads"),
};
if (fs.existsSync(path.join(root, "orbit.policy.json"))) defaults.ORBIT_POLICY = path.join(root, "orbit.policy.json");
for (const [name, value] of Object.entries(defaults)) process.env[name] ??= value;

// stdout carries the MCP protocol: every log line must go to stderr.
// (Approval prompts are refused by the server itself: see createOrbitMcpServer.)
logToStderr();

async function main(): Promise<void> {
  const server = createOrbitMcpServer();
  await server.connect(new StdioServerTransport());
  logger.info(`Orbit MCP server ready on stdio (tool: browse). Files go under ${root}.`);
}

main().catch((err) => {
  logger.error(`MCP server failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
