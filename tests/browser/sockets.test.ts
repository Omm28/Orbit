// Orders that go over a WebSocket, judged by what the server received.
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { WebSocketServer } from "ws";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Agent, AgentOptions } from "../../src/agent/Agent";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { act, idOf, scriptedModel } from "../support/scriptedModel";

const page = (order: string) => `<button id="go">Continue</button><p id="m">connecting</p><script>
  const ws = new WebSocket("ws://" + location.host + "/live", "shop.v1");
  ws.onopen = () => { ws.send('{"type":"presence"}'); setInterval(() => ws.send('{"type":"ping"}'), 100); };
  ws.onmessage = (e) => { m.textContent = e.data; };
  go.onclick = () => ${order};
</script>`;
const PAGES: Record<string, string> = {
  "/json": page(`ws.send(JSON.stringify({ type: "placeOrder", item: "Aero 13", total: 899 }))`),
  "/binary": page(`ws.send(new Uint8Array([255, 254, 3]))`),
  "/encoded": page(`ws.send(new TextEncoder().encode(JSON.stringify({ type: "placeOrder", item: "Aero 13" })))`),
  "/worker": `<button id="go">Continue</button><p id="m"></p><script>go.onclick = () => new Worker("/worker.js")</script>`,
  "/deep": page(`{ ws.send("[".repeat(20000) + "]".repeat(20000)); setTimeout(() => ws.send('{"type":"after"}'), 50); }`),
  "/leaves": page(`{ ws.send(JSON.stringify({ type: "placeOrder", item: "Aero 13" })); ws.close(); }`),
};
const received: string[] = [];
let protocol = "";
let shop: http.Server;
let sockets: WebSocketServer;
let base = "";
beforeAll(async () => {
  shop = http.createServer((req, res) => { 
    if (req.url === "/worker.js") return void res.writeHead(200, { "content-type": "text/javascript" }).end(`const ws = new WebSocket("ws://" + location.host + "/live"); ws.onopen = () => ws.send("hello")`);
    res.writeHead(200, { "content-type": "text/html" }).end(PAGES[req.url!] ?? "");
  });
  sockets = new WebSocketServer({ server: shop, path: "/live" });
  sockets.on("connection", (ws) => {
    protocol = ws.protocol;
    ws.send("ready");
    ws.on("message", (data: Buffer, binary) => {
      const text = binary ? `binary ${data.length}` : data.toString();
      received.push(text);
      if (text.includes("placeOrder")) ws.send("Thanks");
    });
  });
  await new Promise<void>((r) => shop.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
});
afterAll(() => { sockets.close(); shop.close(); shop.closeAllConnections(); });
beforeEach(() => { received.length = 0; });

async function run(at: string, answer: boolean, options: AgentOptions = {}) {
  const asked: string[] = [];
  let text = "";
  const llm = scriptedModel([() => act({ action: "navigate", url: base + at }), (p) => act({ action: "click", orbitId: idOf(p, 'id="go"') }), () => act({ action: "finish", answer: "done" })]);
  const result = await new Agent({
    llm, headless: true, policy: DEFAULT_POLICY, allowDomains: ["127.0.0.1"], maxSteps: 5,
    screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-ws-")), approve: async (q) => { asked.push(q); return answer; }, ...options,
  }).run("Continue", { inspectFinalState: async (s) => { text = await s.page!.innerText("#m"); } });
  return { result, asked, text };
}
const orders = () => received.filter((m) => m.includes("placeOrder"));

describe("an order over a WebSocket", () => {
  it("is held: refused, the server never gets it, while the page's own pings go on", async () => {
    const { result, asked, text } = await run("/json", false);
    expect(asked).toEqual([expect.stringMatching(/^This sends an order to 127\.0\.0\.1:\d+: WEBSOCKET \/live · .*item: Aero 13.*total: 899.*Send it\?$/)]);
    expect(orders()).toEqual([]);
    expect(received.filter((m) => m.includes("ping")).length).toBeGreaterThan(1);
    expect(text).toBe("ready");
    expect(protocol).toBe("shop.v1");
    expect(result.violation?.stage).toBe("request");
    expect(result.requests).toMatchObject([{ method: "WEBSOCKET", decision: "passed" }, { method: "WEBSOCKET", decision: "refused", kind: "order" }]);
  }, 60_000);

  it("approved, it arrives once and the page gets its answer", async () => {
    const { result, text } = await run("/json", true);
    expect(result.success).toBe(true);
    expect(orders()).toHaveLength(1);
    expect(text).toBe("Thanks");
  }, 60_000);

  it("is held too when it is text sent as binary", async () => {
    const { asked } = await run("/encoded", false);
    expect(asked).toHaveLength(1);
    expect(received.filter((m) => m.startsWith("binary"))).toEqual([]);
  }, 60_000);

  it("whose page has closed the socket meanwhile is reported as not sent", async () => {
    const { result } = await run("/leaves", true);
    expect(orders()).toEqual([]);
    expect(result.requests!.at(-1)).toMatchObject({ decision: "abandoned" });
  }, 60_000);

  it("a message nested 20,000 deep is not sent, and does not take the process down", async () => {
    const { result } = await run("/deep", false);
    expect(result.success).toBe(true);
    expect(received.some((m) => m.startsWith("[[["))).toBe(false);
    expect(received).toContain('{"type":"after"}');
    expect(result.requests).toContainEqual(expect.objectContaining({ decision: "refused", why: "a message could not be checked" }));
  }, 60_000);

  it("one opened by a Web Worker cannot be checked, and the record says so", async () => {
    const { result } = await run("/worker", false);
    expect(result.requests).toMatchObject([{ method: "WEBSOCKET", decision: "passed", why: expect.stringContaining("inside a Web Worker") }]);
  }, 60_000);

  it("binary messages pass, and the record says the connection is open", async () => {
    const { result, asked } = await run("/binary", false);
    expect(result.success).toBe(true);
    expect(asked).toEqual([]);
    expect(received).toContain("binary 3");
    expect(result.requests).toMatchObject([{ method: "WEBSOCKET", decision: "passed", why: expect.stringMatching(/^an open connection/) }]);
  }, 60_000);
});
