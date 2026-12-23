// ──────────────────────────────────────────────────
//  Orbit – MCP server
//  Exposes Orbit as one tool, "browse", so other agents (Claude Desktop,
//  Cursor, any MCP client) can hand it a browser task. The same guardrails
//  apply. A blocked action is asked about in the client when it can show a
//  form (MCP elicitation); otherwise nobody can approve it and it is refused.
// ──────────────────────────────────────────────────

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { canElicit, elicitApproval } from "../guard/approval";
import { Agent, AgentOptions, summarizeResult } from "../agent/Agent";
import { stopReason } from "../utils/limit";

export type AgentFactory = (options: AgentOptions) => Pick<Agent, "run">;

export interface OrbitMcpOptions {
  /** Builds the agent for each call (tests pass one with a scripted model). */
  makeAgent?: AgentFactory;
  /** Upper bound on maxSteps a caller may ask for. */
  maxStepsLimit?: number;
  /**
   * Called after each run, before the result is returned: sends the run's
   * trace (see stdio.ts). False when it could not be sent; the result then
   * carries no trace id.
   */
  afterRun?: (traceId: string) => Promise<boolean>;
}

/** The server, and a way to wait for the run in progress, if any. */
export type OrbitMcpServer = McpServer & { idle(): Promise<void>; clientGone(): void };

/** Longer than a task and a slow answer need. A run nobody waits for any more must end some time. */
const RUN_LIMIT_MS = 20 * 60_000;

const BROWSE_DESCRIPTION =
  "Carry out a task in a real web browser (Chromium) and return the result. " +
  "Give a complete instruction including the starting URL, e.g. \"Go to https://en.wikipedia.org/wiki/Playwright_(software) " +
  "and find who develops it\". Navigation is limited to the domains in Orbit's safety policy, and orders, payments, " +
  "deletions and similar actions need the user's approval. Pass outputSchema (a JSON Schema) to get structured data back.";

export function createOrbitMcpServer(options: OrbitMcpOptions = {}): OrbitMcpServer {
  const makeAgent = options.makeAgent ?? ((o: AgentOptions) => new Agent(o));
  const maxStepsLimit = options.maxStepsLimit ?? 30;
  const server = new McpServer({ name: "orbit", version: require("../../package.json").version });

  // One browser task at a time: each run launches its own browser, and
  // parallel runs would compete for the same machine and model quota.
  let queue: Promise<unknown> = Promise.resolve();
  const gone = new AbortController();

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
    async ({ task, maxSteps, outputSchema }, { signal }) => {
      const run = queue.then(async () => {
        // Cancelled while it waited for its turn.
        if (signal.aborted) throw stopReason(signal);
        // Without a client that can ask its user, blocked actions are refused.
        const approval = canElicit(server.server)
          ? { nonInteractive: false, approve: elicitApproval(server.server, AbortSignal.any([gone.signal, signal])) }
          : { nonInteractive: true };
        const agent = makeAgent({ headless: true, maxSteps: maxSteps ?? 15, ...approval });
        const result = await agent.run(task, { outputSchema, signal, timeoutMs: RUN_LIMIT_MS });
        // A client may close the server as soon as it has the result.
        const sent = result.traceId && options.afterRun ? await options.afterRun(result.traceId) : true;
        return sent ? result : { ...result, traceId: undefined };
      });
      queue = run.catch(() => undefined);

      try {
        const result = await run;
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ ...summarizeResult(result), traceId: result.traceId }, null, 2) }],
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

  return Object.assign(server, { idle: () => queue.then(() => undefined), clientGone: () => gone.abort() });
}
