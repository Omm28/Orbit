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
import { openGuardedBrowser } from "./GuardedBrowser";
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
  const browser = await openGuardedBrowser({
    ...base,
    allowedDomains: options.allow.length ? options.allow : ["*"],
    // Looking at a checkout page is fine here: what it sends is what is guarded.
    riskyUrlPatterns: [],
    requests: options.riskyOnly ? "risky" : base.requests,
  }, { headless: options.headless });

  let closing: Promise<void> | undefined;
  const close = () => (closing ??= browser.close());
  try {
    const [command, ...args] = options.command;
    const server = await createGuardServer({
      browser,
      downstream: new StdioClientTransport({ command, args: [...args, "--cdp-endpoint", browser.endpoint], stderr: "inherit", env: getDefaultEnvironment() }),
      fallbackAsk: options.headless ? undefined : windowApproval(),
      version: require("../../package.json").version,
    });
    const stop = () => { void server.close().then(close).then(() => process.exit(0)); };
    process.stdin.once("end", stop);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    browser.context.once("close", stop);
    await server.connect(new StdioServerTransport());
    logger.info(`Orbit guard ready, in front of: ${options.command.join(" ")}`);
  } catch (err) {
    await close();
    throw err;
  }
}
