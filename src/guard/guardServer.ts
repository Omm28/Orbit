// ──────────────────────────────────────────────────
//  Orbit – The guard as an MCP server
//    orbit guard                          guards Playwright MCP
//    orbit guard -- <command> [args]      guards another browser MCP server
//
//  Starts a guarded browser, starts the other server connected to it
//  (--cdp-endpoint), and passes its tools through unchanged. Your agent
//  drives as before; what it makes the browser send goes through Orbit.
// ──────────────────────────────────────────────────

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, CallToolResult, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { logger } from "../utils/logger";
import { ANSWER_TIMEOUT_MS, Ask, canElicit, elicitApproval } from "./approval";
import { GuardedBrowser } from "./GuardedBrowser";
import { Phase } from "./effects";

/**
 * Tools that are kept from the agent. They run code in the other server's
 * own process, where a request can be sent without the browser, and so
 * without the guard.
 */
const UNGUARDABLE = /run_code|run_playwright|cdp_(send|command)/i;

/** What a tool makes the browser do. The rest only look, and change nothing about what was done before. */
export function phaseOf(tool: string, args: Record<string, unknown> = {}): Phase | undefined {
  if (/tabs/i.test(tool)) return args.action === "new" ? "load" : undefined;
  // javascript: runs in the page that is open, as a click does.
  if (/navigate|goto|reload/i.test(tool)) return /^\s*javascript:/i.test(String(args.url ?? "")) ? "input" : "load";
  if (/click|type|press|key|fill|select|hover|drag|drop|upload|evaluate|dialog|check|submit|mouse|touch|act/i.test(tool)) return "input";
  return undefined;
}

/** A page can send its order a moment after the click has returned. */
const SETTLE_MS = 400;

export interface GuardServerOptions {
  /**
   * Opens the browser and names the server being guarded. Called at once, but
   * not waited for: starting both can take half a minute the first time, and
   * a client expects an answer to its greeting well before that.
   */
  open: () => Promise<{ browser: GuardedBrowser; downstream: Transport }>;
  /** How to ask when the MCP client has no forms. Without it, the answer is no. */
  fallbackAsk?: Ask;
  version: string;
}

/** `ready` rejects when the browser or the guarded server could not be started. */
export function createGuardServer({ open, fallbackAsk, version }: GuardServerOptions): Server & { ready: Promise<void> } {
  const client = new Client({ name: "orbit-guard", version });
  const opened = open().then(async ({ browser, downstream }) => {
    await client.connect(downstream);
    return browser.guard;
  });
  opened.catch(() => undefined); // reported by whichever call needs it, and by `ready`

  const server = new Server({ name: "orbit-guard", version }, {
    capabilities: { tools: {} },
    instructions: "A browser whose outgoing requests are guarded by Orbit. When an action would send an order, a payment, a deletion or another change, the user is asked first. If a result says the user refused, do not try another way: tell the user.",
  });

  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    await opened;
    const listed = await client.listTools(request.params);
    return { ...listed, tools: listed.tools.filter((t) => !UNGUARDABLE.test(t.name)) };
  });

  // One tool at a time: an answer must belong to the action that caused the question.
  let turn: Promise<unknown> = Promise.resolve();
  server.setRequestHandler(CallToolRequestSchema, (request, { signal }) => {
    const run = turn.then(() => call(request.params.name, request.params.arguments, signal));
    turn = run.catch(() => undefined);
    return run;
  });

  async function call(name: string, args: Record<string, unknown> | undefined, signal: AbortSignal): Promise<CallToolResult> {
    if (signal.aborted) return { isError: true, content: [{ type: "text", text: "Cancelled before it started." }] };
    if (UNGUARDABLE.test(name)) {
      return { isError: true, content: [{ type: "text", text: `Orbit does not allow ${name}: it could send requests outside the guarded browser.` }] };
    }
    const guard = await opened;
    const notes: string[] = [];
    // A page that tries again at once gets the same no, without another question.
    const refused = new Set<string>();
    // Something a page sent since the last tool ran is answered first.
    await answerHeld(guard, notes, refused, signal);
    guard.takeBlocked();
    const phase = phaseOf(name, args);
    if (phase) guard.requests.enter(phase);

    let finished = false;
    const result = (client.callTool({ name, arguments: args }, undefined, { timeout: ANSWER_TIMEOUT_MS, signal }) as Promise<CallToolResult>)
      .catch((err): CallToolResult => ({ isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] }))
      .finally(() => { finished = true; });
    // The tool may be waiting for the very request that is held, so ask while it runs.
    while (!finished) {
      await answerHeld(guard, notes, refused, signal);
      await Promise.race([result, new Promise((resolve) => setTimeout(resolve, 50))]);
    }
    if (phase) await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    await answerHeld(guard, notes, refused, signal);

    for (const blocked of guard.takeBlocked()) notes.push(`Stopped before loading ${blocked.url}: ${blocked.reason}`);
    const answer = await result;
    // First, so an error or a long page snapshot does not bury it.
    return notes.length ? { ...answer, content: [{ type: "text", text: `[Orbit] ${notes.join("\n[Orbit] ")}` }, ...(answer.content ?? [])] } : answer;
  }

  async function answerHeld(guard: GuardedBrowser["guard"], notes: string[], refused: Set<string>, signal: AbortSignal): Promise<void> {
    for (let held = guard.requests.next; held; held = guard.requests.next) {
      if (refused.has(held.question)) { await held.refuse(); continue; }
      const ask = canElicit(server) ? elicitApproval(server) : fallbackAsk;
      const yes = ask ? await ask(held.question, signal).catch(() => false) : false;
      if (yes) {
        const sent = await held.send();
        notes.push(sent ? `The user approved this and it was sent. ${held.reason}` : `The user approved this, but the page had stopped waiting, so nothing was sent. ${held.reason}`);
      } else {
        refused.add(held.question);
        await held.refuse();
        notes.push(ask
          ? `NOT SENT: the user refused. ${held.reason}. Do not try another way; ask the user what to do.`
          : `NOT SENT: there is no way to ask the user here. ${held.reason}. Tell the user, so they can do this step themselves.`);
      }
      logger.info(`[Guard] ${notes[notes.length - 1]}`);
    }
  }

  server.onclose = () => { void client.close(); };
  return Object.assign(server, { ready: opened.then(() => undefined) });
}
