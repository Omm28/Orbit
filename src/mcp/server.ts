// ──────────────────────────────────────────────────
//  Orbit – MCP server
//  Exposes Orbit as one tool, "browse", so other agents (Claude Desktop,
//  Cursor, any MCP client) can hand it a browser task. The same guardrails
//  apply, and nobody is there to approve a blocked action, so blocked
//  actions are always refused.
// ──────────────────────────────────────────────────

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Agent, AgentOptions } from "../agent/Agent";

export type AgentFactory = (options: AgentOptions) => Pick<Agent, "run">;

export interface OrbitMcpOptions {
  /** Builds the agent for each call (tests pass one with a scripted model). */
  makeAgent?: AgentFactory;
  /** Upper bound on maxSteps a caller may ask for. */
  maxStepsLimit?: number;
}

const BROWSE_DESCRIPTION =
  "Carry out a task in a real web browser (Chromium) and return the result. " +
  "Give a complete instruction including the starting URL, e.g. \"Go to https://en.wikipedia.org/wiki/Playwright_(software) " +
  "and find who develops it\". Navigation is limited to the domains in Orbit's safety policy, and payment, " +
  "account-deletion and similar actions are blocked. Pass outputSchema (a JSON Schema) to get structured data back.";

export function createOrbitMcpServer(options: OrbitMcpOptions = {}): McpServer {
  const makeAgent = options.makeAgent ?? ((o: AgentOptions) => new Agent(o));
  const maxStepsLimit = options.maxStepsLimit ?? 30;
  const server = new McpServer({ name: "orbit", version: require("../../package.json").version });

  // One browser task at a time: each run launches its own browser, and
  // parallel runs would compete for the same machine and model quota.
  let queue: Promise<unknown> = Promise.resolve();

  server.registerTool(
    "browse",
    {
      title: "Browse the web with Orbit",
      description: BROWSE_DESCRIPTION,
      inputSchema: {
        task:         z.string().min(1).describe("The browser task, including the URL to start from."),
        maxSteps:     z.number().int().min(1).max(maxStepsLimit).optional().describe(`Step limit (default 15, at most ${maxStepsLimit}).`),
        outputSchema: z.record(z.string(), z.unknown()).optional().describe("JSON Schema for a structured result, returned as data."),
      },
    },
    async ({ task, maxSteps, outputSchema }) => {
      const run = queue.then(async () => {
        // Nobody can answer an approval prompt here: blocked actions are refused.
        const agent = makeAgent({ headless: true, maxSteps: maxSteps ?? 15, nonInteractive: true });
        return agent.run(task, { outputSchema });
      });
      queue = run.catch(() => undefined);

      try {
        const result = await run;
        const summary = {
          success:     result.success,
          answer:      result.answer,
          data:        result.data,
          blocked:     result.violation ? { stage: result.violation.stage, reason: result.violation.reason } : undefined,
          error:       result.success ? undefined : result.error,
          steps:       result.stepCount,
          visitedUrls: result.visitedUrls,
        };
        return {
          content: [{ type: "text" as const, text: JSON.stringify(summary, null, 2) }],
          isError: !result.success,
        };
      } catch (err: any) {
        return {
          content: [{ type: "text" as const, text: `Orbit could not run the task: ${err.message ?? err}` }],
          isError: true,
        };
      }
    },
  );

  return server;
}
