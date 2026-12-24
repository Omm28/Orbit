// The real Playwright MCP, driving a browser that Orbit guards. As in
// requestGuard.test.ts, the shop's own record of orders decides.
import http from "http";
import type { AddressInfo } from "net";
import path from "path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { DEFAULT_POLICY, SafetyPolicy } from "../../src/agent/Policy";
import { Ask, windowApproval } from "../../src/guard/approval";
import { GuardedBrowser, openGuardedBrowser } from "../../src/guard/GuardedBrowser";
import { createGuardServer } from "../../src/guard/guardServer";
import fs from "fs";
import os from "os";

const PLAYWRIGHT_MCP = path.resolve("node_modules/@playwright/mcp/cli.js");
const ANY_SITE: SafetyPolicy = { ...DEFAULT_POLICY, allowedDomains: ["*"], riskyUrlPatterns: [] };

const orders: string[] = [];
let shop: http.Server;
let base = "";
const order = `fetch('/api/orders', { method: 'POST', body: JSON.stringify({ item: 'Aero 13', total: 899 }) })`;
beforeAll(async () => {
  shop = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      if (req.method === "POST") orders.push(`${req.url} ${body}`);
      res.setHeader("content-type", "text/html");
      if (req.url === "/form") return res.end(`<h1>Review</h1><form action="/api/orders" method="post"><input type="hidden" name="item" value="Aero 13"><button>Continue</button></form>`);
      if (req.url === "/retries") return res.end(`<h1>Review</h1><button onclick="(function again(n) { ${order.replace(/"/g, "&quot;")}.catch(() => n && again(n - 1)) })(8)">Continue</button>`);
      if (req.url === "/later") return res.end(`<button onclick="setTimeout(() => fetch('/api/x7', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ visibility: 'public' }) }), 1200)">Continue</button>`);
      res.end(`<h1>Review</h1><button onclick="${order.replace(/"/g, "&quot;")}.then(() => m.textContent = 'All set', () => m.textContent = 'Could not send')">Continue</button><p id="m"></p>`);
    });
  });
  await new Promise<void>((r) => shop.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
});
afterAll(() => { shop.close(); });
beforeEach(() => { orders.length = 0; });

const open: { close(): Promise<void> }[] = [];
afterEach(async () => { for (const thing of open.splice(0).reverse()) await thing.close(); });

type Answer = (question: string) => { action: "accept" | "decline" | "cancel"; content?: Record<string, boolean> } | Promise<never>;

async function connect({ answer, fallbackAsk, policy = ANY_SITE }: { answer?: Answer; fallbackAsk?: Ask; policy?: SafetyPolicy } = {}): Promise<{ client: Client; browser: GuardedBrowser }> {
  const browser = await openGuardedBrowser(policy, { headless: true });
  open.push(browser);
  const server = createGuardServer({
    fallbackAsk, version: "test",
    open: async () => ({
      browser,
      downstream: new StdioClientTransport({ command: process.execPath, args: [PLAYWRIGHT_MCP, "--cdp-endpoint", browser.endpoint], env: getDefaultEnvironment(), stderr: "ignore" }),
    }),
  });
  const client = new Client({ name: "test", version: "1" }, { capabilities: answer ? { elicitation: { form: {} } } : {} });
  if (answer) client.setRequestHandler(ElicitRequestSchema, (r) => answer(r.params.message));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  open.push(client);
  return { client, browser };
}

const text = (r: any): string => r.content.map((c: any) => c.text ?? "").join("\n");
/** Opens the page with Playwright MCP's own tools and clicks its Continue button. */
async function clickContinue(client: Client, page: string) {
  await client.callTool({ name: "browser_navigate", arguments: { url: base + page } });
  const snapshot = text(await client.callTool({ name: "browser_snapshot", arguments: {} }));
  const ref = /button "Continue"[^\n]*\[ref=(\w+)\]/.exec(snapshot)?.[1];
  expect(ref, snapshot).toBeDefined();
  return client.callTool({ name: "browser_click", arguments: { element: "Continue", target: ref } });
}

describe("orbit guard under the real Playwright MCP", () => {
  it.each(["/fetch", "/form"])("%s: refused in the client's form, the shop gets no order and the agent is told", async (page) => {
    const questions: string[] = [];
    const { client } = await connect({ answer: (q) => { questions.push(q); return { action: "decline" }; } });
    const result = await clickContinue(client, page);
    expect(orders).toEqual([]);
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatch(/^This sends an order to 127\.0\.0\.1:\d+: POST \/api\/orders · item: Aero 13/);
    expect(text(result)).toMatch(/^\[Orbit\] NOT SENT: the user refused/);
  });

  it.each(["/fetch", "/form"])("%s: approved, the shop gets the order once", async (page) => {
    const { client } = await connect({ answer: () => ({ action: "accept", content: { send: true } }) });
    const result = await clickContinue(client, page);
    expect(orders).toHaveLength(1);
    expect(text(result)).toMatch(/^\[Orbit\] The user approved this and it was sent/);
  });

  it("a page that tries again at once is refused again, without asking again", async () => {
    const questions: string[] = [];
    const { client } = await connect({ answer: (q) => { questions.push(q); return { action: "decline" }; } });
    await clickContinue(client, "/retries");
    expect(questions).toHaveLength(1);
    expect(orders).toEqual([]);
  });

  it("accepting the form without ticking the box is a no", async () => {
    const { client } = await connect({ answer: () => ({ action: "accept", content: { send: false } }) });
    await clickContinue(client, "/fetch");
    expect(orders).toEqual([]);
  });

  it("a call cancelled while its question is open is a no, and the next call goes ahead", async () => {
    const stop = new AbortController();
    const { client } = await connect({ answer: () => { setTimeout(() => stop.abort(), 100); return new Promise<never>(() => undefined); } });
    await client.callTool({ name: "browser_navigate", arguments: { url: base + "/fetch" } });
    const ref = /button "Continue"[^\n]*\[ref=(\w+)\]/.exec(text(await client.callTool({ name: "browser_snapshot", arguments: {} })))![1];
    await client.callTool({ name: "browser_click", arguments: { element: "Continue", target: ref } }, undefined, { signal: stop.signal }).catch(() => undefined);
    const before = Date.now();
    expect(text(await client.callTool({ name: "browser_snapshot", arguments: {} }))).toContain("Continue");
    expect(Date.now() - before).toBeLessThan(10_000);
    expect(orders).toEqual([]);
  });

  it("a client without forms, and no window: nothing is sent", async () => {
    const { client } = await connect();
    expect(text(await clickContinue(client, "/fetch"))).toContain("NOT SENT: there is no way to ask the user here");
    expect(orders).toEqual([]);
  });

  it.each([["#yes", 1], ["#no", 0]] as const)("a client without forms: Orbit's own window asks, %s", async (button, sent) => {
    let shown = "";
    const ask = windowApproval({ headless: true, onOpen: (page) => { void (async () => { shown = await page.innerText("body"); await page.click(button); })(); } });
    const { client } = await connect({ fallbackAsk: ask });
    await clickContinue(client, "/fetch");
    expect(orders).toHaveLength(sent);
    expect(shown).toContain("This sends an order to 127.0.0.1");
    expect(shown).toMatch(/total\s+899/);
  });

  it("an order sent by injected JavaScript is held like a click", async () => {
    const { client } = await connect({ answer: () => ({ action: "decline" }) });
    await client.callTool({ name: "browser_navigate", arguments: { url: base + "/fetch" } });
    await client.callTool({ name: "browser_evaluate", arguments: { function: `() => { ${order}; }` } });
    expect(orders).toEqual([]);
  });

  it("the tool that can send requests outside the browser is gone", async () => {
    const { client } = await connect({ answer: () => ({ action: "decline" }) });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("browser_click");
    expect(names.filter((n) => /run_code/.test(n))).toEqual([]);
    const result = await client.callTool({ name: "browser_run_code_unsafe", arguments: { code: `async (page) => page.request.post("${base}/api/orders")` } });
    expect(result.isError).toBe(true);
    expect(orders).toEqual([]);
  });

  it("looking at the tabs after a click does not make what the page then sends look like loading", async () => {
    const questions: string[] = [];
    const { client } = await connect({ answer: (q) => { questions.push(q); return { action: "decline" }; } });
    await client.callTool({ name: "browser_navigate", arguments: { url: base + "/later" } });
    const ref = /button "Continue"[^\n]*\[ref=(\w+)\]/.exec(text(await client.callTool({ name: "browser_snapshot", arguments: {} })))![1];
    await client.callTool({ name: "browser_click", arguments: { element: "Continue", target: ref } });
    await client.callTool({ name: "browser_tabs", arguments: { action: "list" } });
    await new Promise((r) => setTimeout(r, 1500));
    await client.callTool({ name: "browser_snapshot", arguments: {} });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain("visibility: public");
    expect(orders).toEqual([]);
  });

  it("cleans up after a guard that was killed, and leaves one that is running alone", async () => {
    const folder = (owner: number) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-guard-"));
      fs.writeFileSync(path.join(dir, "orbit-owner"), String(owner));
      return dir;
    };
    const [dead, alive] = [folder(2 ** 30), folder(process.pid)];
    await (await openGuardedBrowser(ANY_SITE, { headless: true })).close();
    expect(fs.existsSync(dead)).toBe(false);
    expect(fs.existsSync(alive)).toBe(true);
    fs.rmSync(alive, { recursive: true });
  });

  it("--allow keeps the browser on the named sites", async () => {
    const { client } = await connect({ policy: { ...ANY_SITE, allowedDomains: ["example.com"] } });
    expect(text(await client.callTool({ name: "browser_navigate", arguments: { url: base + "/fetch" } }))).toContain("[Orbit] Stopped before loading");
  });
});
