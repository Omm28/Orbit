// ──────────────────────────────────────────────────
//  Orbit – `orbit guard`
// ──────────────────────────────────────────────────

import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseArgs } from "util";
import { loadPolicy } from "../agent/Policy";
import { UsageError, domainOf } from "../cliArgs";
import { logToStderr, logger } from "../utils/logger";
import { windowApproval } from "./approval";
import { GuardedBrowser, openGuardedBrowser } from "./GuardedBrowser";
import { createGuardServer } from "./guardServer";

export const GUARD_USAGE = `Usage: orbit guard [options] [-- <browser MCP server command>]

An MCP server that puts Orbit's guard under another browser MCP server
(Playwright MCP unless you name one). Orders, payments, deletions and other
changes wait for your yes. No model key needed: your MCP client's model drives.

Options:
  --allow <domain>   Only these sites may be opened (repeatable; default: any)
  --risky-only       Ask only about orders, payments, deletions, messages and
                     permissions, not about every change Orbit does not recognise
  --policy <file>    Safety policy JSON
  --headless         No browser window, and no approval window either
  -h, --help         Show this help`;

/** Pinned: a guard should not change what it guards without anyone noticing. */
export const DEFAULT_SERVER = ["npx", "-y", "@playwright/mcp@0.0.88"];

export interface GuardOptions { allow: string[]; riskyOnly: boolean; headless: boolean; policy?: string; command: string[] }

export function parseGuardArgs(argv: string[]): GuardOptions | "help" {
  const split = argv.indexOf("--");
  const own = split < 0 ? argv : argv.slice(0, split);
  const command = split < 0 ? DEFAULT_SERVER : argv.slice(split + 1);
  let values;
  try {
    ({ values } = parseArgs({ args: own, options: {
      allow: { type: "string", multiple: true }, "risky-only": { type: "boolean" }, policy: { type: "string" },
      headless: { type: "boolean" }, help: { type: "boolean", short: "h" },
    } }));
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  if (values.help) return "help";
  if (!command.length) throw new UsageError("Nothing after --. Name the browser MCP server to guard, or leave out the --.");
  return { allow: (values.allow ?? []).map(domainOf), riskyOnly: values["risky-only"] ?? false, headless: values.headless ?? false, policy: values.policy, command };
}

export async function runGuard(argv: string[]): Promise<void> {
  const options = parseGuardArgs(argv);
  if (options === "help") { console.log(GUARD_USAGE); return; }
  logToStderr(); // stdout carries the MCP protocol

  const base = loadPolicy(options.policy);
  const policy = {
    ...base,
    allowedDomains: options.allow.length ? options.allow : ["*"],
    // Looking at a checkout page is fine here: what it sends is what is guarded.
    riskyUrlPatterns: [],
    requests: options.riskyOnly ? "risky" as const : base.requests,
  };

  let browser: GuardedBrowser | undefined;
  let stopping = false;
  const stop = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    await server.close().catch(() => undefined);
    await browser?.close();
    process.exit(code);
  };
  const server = createGuardServer({
    open: async () => {
      browser = await openGuardedBrowser(policy, { headless: options.headless });
      browser.context.once("close", () => void stop());
      // The client left while the browser was starting.
      if (stopping) await browser.close();
      const [command, ...args] = options.command;
      return { browser, downstream: new StdioClientTransport({ command, args: [...args, "--cdp-endpoint", browser.endpoint], stderr: "inherit", env: getDefaultEnvironment() }) };
    },
    fallbackAsk: options.headless ? undefined : windowApproval(),
    version: require("../../package.json").version,
  });
  process.stdin.once("end", () => void stop());
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
  await server.connect(new StdioServerTransport());
  try {
    await server.ready;
  } catch (err) {
    if (stopping) return;
    logger.error(`orbit guard could not start: ${err instanceof Error ? err.message : err}`);
    return stop(1);
  }
  logger.info(`Orbit guard ready, in front of: ${options.command.join(" ")}`);
}
