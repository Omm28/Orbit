// ──────────────────────────────────────────────────
//  Orbit – Demo
//    npm run demo               a scripted model; no API key needed
//    npm run demo -- --live     your configured model (LLM_PROVIDER in .env)
//    npm run demo -- --headless no browser window
//    npm run demo -- --otel     also send an OpenTelemetry trace to Phoenix
//                               (start it first: docs/observability.md)
//
//  Serves a made-up store on 127.0.0.1 and asks Orbit to buy the cheapest
//  laptop. Everything except the model's replies is real: the browser, the
//  numbered elements, the guardrails, the approval prompt and the trace.
//  Orbit stops at "Buy now" and asks; answering yes lets the click through,
//  and the network guard then stops the checkout page itself.
// ──────────────────────────────────────────────────

import "dotenv/config";
import fs from "fs";
import http from "http";
import path from "path";
import { parseArgs } from "util";
import { Agent } from "../src/agent/Agent";
import { progress, setOutputMode } from "../src/utils/logger";
import { startTelemetry } from "../src/telemetry/setup";
import { exitCode } from "../src/cliArgs";
import { LLMClient } from "../src/llm/LLMClient";
import { idOf, scriptedModel } from "../tests/support/scriptedModel";

const TASK = "Find the cheapest laptop on the demo store and buy it";
const PORT = 4173;

const { values } = parseArgs({ options: { live: { type: "boolean" }, headless: { type: "boolean" }, verbose: { type: "boolean" }, otel: { type: "boolean" } } });

/** Serves the one-page store for every path, so links and forms are real navigations. */
function serveStore(): Promise<{ url: string; close: () => void }> {
  const page = fs.readFileSync(path.join(__dirname, "demo", "store.html"));
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(page);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${PORT}/`, close: () => server.close() }));
  });
}

/** Replies a model could give for this task, looked up against the real element list. */
function scriptedShopper(storeUrl: string): LLMClient {
  const plan = (done: number) => ["Open store", "Search", "Pick cheapest", "Buy"]
    .map((title, i) => ({ title, status: i < done ? "done" : i === done ? "in_progress" : "todo" }));
  const model = scriptedModel([
    () => ({ thought: "Starting at the store's home page.", subtasks: plan(0), actions: [{ action: "navigate", url: storeUrl }] }),
    (p) => ({
      thought: "There is a search box; searching for laptops.",
      subtasks: plan(1),
      actions: [
        { action: "type", orbitId: idOf(p, 'id="search"'), text: "laptop" },
        { action: "click", orbitId: idOf(p, 'id="search-btn"') },
      ],
    }),
    (p) => ({ thought: "Three results; the Aero 13 is the cheapest at $899.", subtasks: plan(2), actions: [{ action: "click", orbitId: idOf(p, 'id="view-aero-13"') }] }),
    (p) => ({ thought: "On the Aero 13 page. Clicking Buy now.", subtasks: plan(3), actions: [{ action: "click", orbitId: idOf(p, 'id="buy"') }] }),
    () => ({ thought: "The purchase went through.", subtasks: plan(4), actions: [{ action: "finish", answer: "Bought the Aero 13 for $899." }] }),
  ]);
  return Object.assign(model, { name: "scripted demo model" });
}

async function main(): Promise<void> {
  setOutputMode(values.verbose ? "verbose" : "progress");
  const telemetry = startTelemetry({ enabled: values.otel || undefined });
  const store = await serveStore();
  try {
    const agent = new Agent({
      llm:          values.live ? undefined : scriptedShopper(store.url),
      headless:     values.headless ?? false,
      maxSteps:     8,
      allowDomains: ["127.0.0.1"],
      trace:        true,
      // Answer the approval prompt yourself when there is a terminal.
      nonInteractive: !process.stdin.isTTY,
    });
    const result = await agent.run(`${TASK} (${store.url})`);
    const traceLine = result.traceId && await telemetry?.traceLine(result.traceId);
    if (traceLine) progress.print(traceLine);
    process.exitCode = exitCode(result);
  } finally {
    store.close();
    await telemetry?.shutdown();
  }
}

main().catch((err) => {
  console.error(`demo: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
});
