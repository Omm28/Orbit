// A run must always end: when the caller stops it, when its time is up, and
// when the page, the model or whoever answers the questions never does.
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Agent, AgentOptions, RunOptions } from "../../src/agent/Agent";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { LLMClient } from "../../src/llm/LLMClient";
import { act, idOf, scriptedModel } from "../support/scriptedModel";

const PAGES: Record<string, string> = {
  "/loop": `<button id="go">Go</button><script>go.onclick = () => { for (;;); }</script>`,
  "/alerts": `<button id="go">Go</button><script>go.onclick = () => { for (;;) alert(1); }</script>`,
  "/alert-timer": `<button id="go">Go</button><script>setInterval(() => alert(1), 1)</script>`,
  "/order": `<button id="go">Continue</button><script>go.onclick = () => fetch("/api/orders", { method: "POST", body: '{"item":"Aero 13"}' })</script>`,
  "/redirects": `<p>Hello</p><script>setTimeout(() => { location.href = "http://not-allowed.test/x" }, 200)</script>`,
  "/plain": `<button id="go">Go</button>`,
};
let orders = 0;
let shop: http.Server;
let base = "";
const shots = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-stop-"));
beforeAll(async () => {
  shop = http.createServer((req, res) => {
    if (req.method === "POST") orders++;
    res.writeHead(200, { "content-type": "text/html" }).end(PAGES[req.url!] ?? "ok");
  });
  await new Promise<void>((r) => shop.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
});
afterAll(() => { shop.close(); fs.rmSync(shots, { recursive: true, force: true }); });
beforeEach(() => { orders = 0; });

type Reply = Parameters<typeof scriptedModel>[0][number];
const click: Reply = (p) => act({ action: "click", orbitId: idOf(p, 'id="go"') });
const finish: Reply = () => act({ action: "finish", answer: "done" });
const never = () => new Promise<never>(() => undefined);

const agent = (options: AgentOptions) => new Agent({
  headless: true, policy: DEFAULT_POLICY, allowDomains: ["127.0.0.1"], screenshotDir: shots, maxSteps: 6, ...options,
});
function run(page: string, runOptions: RunOptions, options: AgentOptions = {}, steps: Reply[] = [click, finish]) {
  const llm = scriptedModel([() => act({ action: "navigate", url: base + page }), ...steps]);
  return agent({ llm, nonInteractive: true, ...options }).run("Try the page", runOptions);
}
/** Aborts `ms` after the function it returns is called; gives back how long the run then took to end. */
function stopper(ms = 300) {
  const controller = new AbortController();
  let at = 0;
  return { signal: controller.signal, arm: () => { setTimeout(() => { at = Date.now(); controller.abort(); }, ms); }, since: () => Date.now() - at };
}

describe("stopping a run", () => {
  it.each(["/loop", "/alerts"])("while the page is stuck (%s)", async (page) => {
    const stop = stopper(1_500);
    const result = await run(page, { signal: stop.signal }, {}, [(p) => { stop.arm(); return click(p); }, finish]);
    expect(result).toMatchObject({ success: false, error: "Stopped by the caller." });
    expect(stop.since()).toBeLessThan(5_000);
  }, 60_000);

  it("while the model is thinking, and tells the model's client", async () => {
    const stop = stopper();
    let told = false;
    const llm: LLMClient = { name: "slow", chat: (_, o) => { o!.signal!.addEventListener("abort", () => { told = true; }); stop.arm(); return never(); } };
    const result = await agent({ llm, nonInteractive: true }).run("Think", { signal: stop.signal });
    expect(result.error).toBe("Stopped by the caller.");
    expect(told).toBe(true);
    expect(stop.since()).toBeLessThan(5_000);
  }, 60_000);

  it("while an order waits for a yes: a yes that comes later sends nothing", async () => {
    const stop = stopper();
    let answer!: (yes: boolean) => void;
    const result = await run("/order", { signal: stop.signal }, {
      nonInteractive: false, approve: () => { stop.arm(); return new Promise((r) => { answer = r; }); },
    });
    answer(true);
    await new Promise((r) => setTimeout(r, 500));
    expect(result).toMatchObject({ success: false, error: "Stopped by the caller.", requests: [{ decision: "refused", kind: "order", url: `${base}/api/orders` }] });
    expect(orders).toBe(0);
  }, 60_000);

  it("before it started: no browser, no model", async () => {
    const llm: LLMClient = { chat: () => { throw new Error("asked"); } };
    const result = await agent({ llm }).run("x", { signal: AbortSignal.abort("changed my mind") });
    expect(result).toMatchObject({ success: false, error: "Stopped: changed my mind", stepCount: 0 });
  });

  it("when its time is up", async () => {
    const result = await run("/plain", { timeoutMs: 4_000 }, { llm: { chat: never } });
    expect(result.error).toBe("Stopped: the run took longer than 4.0s.");
  }, 60_000);
});

describe("without anyone stopping it", () => {
  it.each([Infinity, 2 ** 31])("a limit of %s is no limit", async (timeoutMs) => {
    expect((await run("/plain", { timeoutMs })).error).toBeUndefined();
  }, 60_000);

  it.each([NaN, -1])("a limit of %s is a mistake, and says so", async (timeoutMs) => {
    expect((await run("/plain", { timeoutMs })).error).toMatch(/^timeoutMs must be a number of milliseconds/);
  }, 60_000);

  it("a look at the final page does not outlast the limit by much", async () => {
    const start = Date.now();
    await run("/loop", { timeoutMs: 4_000, inspectFinalState: ({ page }) => page!.title() });
    expect(Date.now() - start).toBeLessThan(20_000);
  }, 60_000);

  it("a page in an endless loop ends the run with an error that says so", async () => {
    const result = await run("/loop", {});
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/did not answer|Timeout|timed out/i);
  }, 240_000);

  it("a page that opens alerts for ever neither crashes the process nor hangs the run", async () => {
    const result = await run("/alert-timer", { timeoutMs: 60_000 });
    expect(typeof result.success).toBe("boolean");
  }, 90_000);
});

describe("who may say yes", () => {
  it.each([["no"], [1], [{}], [undefined]])("only true is a yes, not %j", async (value) => {
    const result = await run("/order", {}, { nonInteractive: false, approve: (async () => value) as never });
    expect(result.violation?.stage).toBe("request");
    expect(orders).toBe(0);
  }, 60_000);

  it("a callback that fails is a no, and the block is on the record", async () => {
    const result = await run("/order", {}, { nonInteractive: false, approve: async () => { throw new Error("window closed"); } });
    expect(result).toMatchObject({ success: false, violation: { stage: "request" }, requests: [{ decision: "refused" }] });
    expect(orders).toBe(0);
  }, 60_000);

  it("nobody is asked about an upload that no yes could allow", async () => {
    const asked: string[] = [];
    const result = await run("/plain", {}, { nonInteractive: false, approve: async (q) => { asked.push(q); return true; } },
      [(p) => act({ action: "uploadFile", orbitId: idOf(p, 'id="go"'), filePath: "../../secret.txt" }), finish]);
    expect(asked).toEqual([]);
    expect(result.violation?.stage).toBe("pre-action");
  }, 60_000);
});

it("the trace is in the result as an object, and Playwright's own options reach the browser", async () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-trace-"));
  let language = "";
  const result = await run("/plain", { inspectFinalState: async ({ page }) => { language = await page!.evaluate(() => navigator.language); } }, {
    trace: true, traceDir, browser: { context: { locale: "de-DE" } },
  }, [finish]);
  expect(language).toBe("de-DE");
  expect(result.trace!.steps).toHaveLength(2);
  expect(JSON.parse(fs.readFileSync(path.join(path.dirname(result.tracePath!), "trace.json"), "utf8"))).toEqual(JSON.parse(JSON.stringify(result.trace)));
}, 60_000);

it("two runs of one agent at the same time each have their own browser", async () => {
  const llm: LLMClient = { chat: async () => { await new Promise((r) => setTimeout(r, 500)); return { text: JSON.stringify(act({ action: "finish", answer: "done" })) }; } };
  const one = agent({ llm, nonInteractive: true });
  const results = await Promise.all([one.run("a"), one.run("b")]);
  expect(results.map((r) => r.success)).toEqual([true, true]);
}, 60_000);

it("a page the policy kept from loading is in the result, also when the page tried it by itself", async () => {
  const script = scriptedModel([() => act({ action: "navigate", url: `${base}/redirects` }), () => act({ action: "readPage" }), finish]);
  // The page goes off on its own while the model is thinking, not during one of the agent's actions.
  const llm: LLMClient = { chat: async (m) => { await new Promise((r) => setTimeout(r, 600)); return script.chat(m); } };
  const result = await run("/redirects", {}, { llm });
  expect(result.success).toBe(true);
  expect(result.blockedNavigations).toMatchObject([{ url: "http://not-allowed.test/x", method: "GET" }]);
}, 60_000);
