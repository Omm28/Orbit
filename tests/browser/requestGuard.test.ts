// The whole agent loop against a real local shop. What counts is what the
// shop received, not what Orbit says happened.
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Agent, AgentOptions } from "../../src/agent/Agent";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { act, idOf, scriptedModel } from "../support/scriptedModel";

const received: string[] = [];
let server: http.Server;
let base = "";
const send = (js: string) => `<button id="go">BTN</button><p id="m"></p><script>go.onclick = async () => { ${js} }</script>`;
const order = `fetch('/api/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ item: 'Aero 13', total: 899 }) })`;
const PAGES: Record<string, string> = {
  "/fetch": send(`await ${order}; m.textContent = "All set"`),
  "/late": send(`setTimeout(() => ${order}.then(() => m.textContent = "All set"), 1500)`),
  "/twice": send(`await ${order}; await ${order}; m.textContent = "All set"`),
  "/beacon": send(`navigator.sendBeacon('/api/orders', 'item=aero')`),
  "/xhr": send(`const x = new XMLHttpRequest(); x.open('POST', '/api/orders'); x.send('item=aero')`),
  "/give-up": send(`const c = new AbortController(); setTimeout(() => c.abort(), 700); await fetch('/api/orders', { method: 'POST', body: 'item=aero', signal: c.signal }).catch(() => {}); m.textContent = "Gave up"`),
  "/form": `<form action="/api/orders" method="post"><input name="item" value="Aero 13"><button id="go">BTN</button></form>`,
  "/frame": `<iframe srcdoc="<form action='${"/api/orders"}' method='post'><input name='item' value='x'><button id='go'>BTN</button></form>"></iframe>`,
  "/popup": `<form action="/api/orders" method="post" target="_blank"><input name="item" value="x"><button id="go">BTN</button></form>`,
  "/search-page": send(`await fetch('/api/search', { method: 'POST', body: JSON.stringify({ q: 'buy' }) }); m.textContent = "Found 3"`),
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      if (req.method !== "GET") received.push(`${req.method} ${url.pathname} ${body}`);
      res.writeHead(200, { "content-type": "text/html" });
      res.end((PAGES[url.pathname] ?? "<p>ok</p>").replace("BTN", url.searchParams.get("label") ?? "Continue"));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.close(); });
beforeEach(() => { received.length = 0; });

async function clickGo(page: string, options: AgentOptions = {}, extra: object[] = []) {
  const llm = scriptedModel([
    () => act({ action: "navigate", url: base + page }),
    (p) => act({ action: "click", orbitId: idOf(p, 'id="go"') }),
    ...extra.map((a) => () => act(a)),
    () => act({ action: "finish", answer: "done" }),
  ]);
  return new Agent({ llm, headless: true, policy: DEFAULT_POLICY, maxSteps: 6, allowDomains: ["127.0.0.1"], screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-rg-")), ...options }).run("go");
}

describe("the request guard, whatever the button says", () => {
  it.each(["Continue", "Yes, place it", "Bestellung abschicken", "Delete", "✓"])("nobody to ask, button %s: the shop receives nothing", async (label) => {
    const result = await clickGo(`/fetch?label=${encodeURIComponent(label)}`, { nonInteractive: true });
    expect(received).toEqual([]);
    expect(result).toMatchObject({ success: false, violation: { stage: "request" } });
    expect(result.requests).toMatchObject([{ decision: "refused" }]);
  });

  it.each(["/fetch", "/xhr", "/beacon", "/form", "/frame", "/popup", "/late"])("%s: asks with the contents, and a yes sends it exactly once", async (page) => {
    const questions: string[] = [];
    const wait = page === "/late" ? [{ action: "scroll", direction: "down", amount: 10 }, { action: "waitForText", text: "All set", timeout: 4000 }] : [];
    const result = await clickGo(page, { approve: async (q) => { questions.push(q); expect(received).toEqual([]); return true; } }, wait);
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatch(/^This sends an order to 127\.0\.0\.1:\d+: POST \/api\/orders · .*Send it\?$/);
    expect(received).toHaveLength(1);
    expect(received[0]).toContain("POST /api/orders");
    expect(result.requests).toMatchObject([{ decision: "approved", status: 200 }]);
  });

  it.each(["/fetch", "/form", "/frame", "/popup", "/beacon"])("%s: a no sends nothing", async (page) => {
    const result = await clickGo(page, { approve: async () => false });
    expect(received).toEqual([]);
    expect(result.violation?.stage).toBe("request");
  });

  it("a yes covers one request: a second identical order needs its own", async () => {
    const answers = [true, false];
    const result = await clickGo("/twice", { approve: async () => answers.shift()! });
    expect(received).toHaveLength(1);
    expect(result.violation?.stage).toBe("request");
  });

  it("an answer slower than the page's patience sends nothing, and the run knows", async () => {
    const result = await clickGo("/give-up", { approve: () => new Promise((r) => setTimeout(() => r(true), 2500)) });
    expect(received).toEqual([]);
    expect(result.requests).toMatchObject([{ decision: "abandoned" }]);
  });

  it("a slow human is fine: a form post waits as long as it takes", async () => {
    const result = await clickGo("/form", { approve: () => new Promise((r) => setTimeout(() => r(true), 8000)) });
    expect(received).toHaveLength(1);
    expect(result.success).toBe(true);
  });

  it("a search is not held", async () => {
    const result = await clickGo("/search-page", { nonInteractive: true });
    expect(received).toHaveLength(1);
    expect(result.success).toBe(true);
  });

  it("cannot finish while an order is waiting", async () => {
    // The order is sent 1.5 s after the click; the model waits, then says it is done.
    const result = await clickGo("/late", { nonInteractive: true }, [{ action: "waitForText", text: "never", timeout: 1800 }]);
    expect(received).toEqual([]);
    expect(result.success).toBe(false);
    expect(result.violation?.stage).toBe("request");
  });
});
