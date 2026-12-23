// Longer flows through the whole agent: several requests in a row, pages
// that send by themselves, windows that close. Each of these once hung the
// run, failed it after the order was sent, or could have ordered twice.
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Agent, AgentOptions } from "../../src/agent/Agent";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { act, idOf, scriptedModel } from "../support/scriptedModel";

const button = (js: string) => `<button id="go">Continue</button><p id="m"></p><script>go.onclick = async () => { ${js} }</script>`;
const form = (action: string, fields = `<input type="hidden" name="item" value="Aero 13">`) => `<form id="f" action="${action}" method="post">${fields}<button id="go">Continue</button></form>`;
const post = (to: string) => `fetch('${to}', { method: 'POST', body: 'item=x' })`;
const PAGES: Record<string, string> = {
  "/handoff": form("/orders/hand-over"),
  "/orders/hand-over": `${form("/bank/step", `<input type="hidden" name="amount" value="899">`)}<script>f.submit()</script>`,
  "/bank/step": `<p>Paid</p>`,
  "/review": form("/checkout/confirm"),
  "/checkout/confirm": `<p>Thank you</p>`,
  "/beacon-and-form": `${form("/api/orders")}<script>go.onclick = (e) => { e.preventDefault(); navigator.sendBeacon('/api/orders', 'item=beacon'); setTimeout(() => f.submit(), 530) }</script>`,
  "/beacon-and-form-now": `${form("/api/orders")}<script>go.onclick = () => { navigator.sendBeacon('/api/orders', 'item=beacon') }</script>`,
  "/result-form": form("/result"),
  "/result": `<p>Saved</p>`,
  "/payment-window": button(`window.open('/pay-window')`),
  "/pay-window": `<script>${post("/api/orders")}.then(() => window.close())</script>`,
  "/framed": `<iframe src="/go-away"></iframe>`,
  "/four": button(`await ${post("/api/address")}; await ${post("/api/shipping")}; await ${post("/api/billing")}; await ${post("/api/orders")}; m.textContent = "All set"`),
  "/by-itself": `<p>Hello</p><button id="go">Look</button>${form("/api/orders").replace('id="go"', "")}<script>go.onclick = () => setTimeout(() => f.submit(), 900)</script>`,
};
const received: string[] = [];
const visited: string[] = [];
let shop: http.Server;
let base = "";
beforeAll(async () => {
  shop = http.createServer((req, res) => {
    req.resume().on("end", () => {
      const at = new URL(req.url!, "http://x").pathname;
      if (req.method !== "GET") received.push(at);
      visited.push(`${req.headers.host!.split(":")[0]} ${at}`);
      if (at === "/go-away") { res.writeHead(302, { location: `${base.replace("127.0.0.1", "localhost")}/landed` }); return res.end(); }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGES[at] ?? "<p>ok</p>");
    });
  });
  await new Promise<void>((r) => shop.listen(0, r));
  base = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
});
afterAll(() => { shop.close(); });
beforeEach(() => { received.length = 0; visited.length = 0; });

type Reply = Parameters<typeof scriptedModel>[0][number];
async function run(page: string, options: AgentOptions, after: Reply[] = []) {
  const llm = scriptedModel([
    () => act({ action: "navigate", url: base + page }),
    (p) => act({ action: "click", orbitId: idOf(p, 'id="go"') }),
    ...after,
    () => act({ action: "finish", answer: "done" }),
  ]);
  const started = Date.now();
  const result = await new Agent({ llm, headless: true, policy: DEFAULT_POLICY, maxSteps: 9, allowDomains: ["127.0.0.1"], screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-rf-")), ...options }).run("go");
  return { result, seconds: (Date.now() - started) / 1000 };
}
const yes = (questions: string[]) => async (q: string) => { questions.push(q); return true; };

describe("several requests in one go", () => {
  it("a form whose answer posts itself on to the bank: two questions, each sent once", async () => {
    const asked: string[] = [];
    const { result } = await run("/handoff", { approve: yes(asked) });
    expect(asked.map((q) => /POST (\S+)/.exec(q)?.[1])).toEqual(["/orders/hand-over", "/bank/step"]);
    expect(received).toEqual(["/orders/hand-over", "/bank/step"]);
    expect(result.success).toBe(true);
  });

  it("the same, with a no at the second: the first is not sent again", async () => {
    const answers = [true, false];
    const { result } = await run("/handoff", { approve: async () => answers.shift()! });
    expect(received).toEqual(["/orders/hand-over"]);
    expect(result.violation?.stage).toBe("request");
  });

  it.each(["/beacon-and-form", "/beacon-and-form-now"])("%s, with nobody to ask: ends soon, sends nothing", async (page) => {
    const { result, seconds } = await run(page, { nonInteractive: true });
    expect(received).toEqual([]);
    expect(result.success).toBe(false);
    expect(seconds).toBeLessThan(20);
  });

  it("four requests from one click each get their own question, and none is cut off", async () => {
    const asked: string[] = [];
    const { result } = await run("/four", { approve: yes(asked) });
    expect(asked).toHaveLength(4);
    expect(received).toEqual(["/api/address", "/api/shipping", "/api/billing", "/api/orders"]);
    expect(result.success).toBe(true);
  });
});

describe("a form sent to an address the policy blocks", () => {
  it("is asked about once, with what is in it, and sent once", async () => {
    const asked: string[] = [];
    const { result } = await run("/review", { approve: yes(asked) });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("POST /checkout/confirm · item: Aero 13");
    expect(received).toEqual(["/checkout/confirm"]);
    expect(result.requests).toMatchObject([{ decision: "approved", status: 200 }]);
    expect(result.success).toBe(true);
  });

  it("is not sent without a yes, and the form is still there", async () => {
    const { result } = await run("/review", { nonInteractive: true });
    expect(received).toEqual([]);
    expect(result.violation?.stage).toBe("request");
  });
});

describe("after a yes", () => {
  it("a payment window that closes itself is not a failed step", async () => {
    const { result } = await run("/payment-window", { approve: async () => true });
    expect(received).toEqual(["/api/orders"]);
    expect(result.error).toBeUndefined();
    expect(result.success).toBe(true);
  });

  it("recovering from errors does not send the form again, and does not hang", async () => {
    const asked: string[] = [];
    const fail: Reply = () => act({ action: "click", orbitId: 999 });
    const { result, seconds } = await run("/result-form", { approve: yes(asked), maxRetries: 2 }, [fail, fail, fail]);
    expect(received).toEqual(["/result"]);
    expect(asked).toHaveLength(1);
    expect(result.success).toBe(true);
    expect(seconds).toBeLessThan(40);
  });

  it("refreshing the answer to a form asks before the form is sent again", async () => {
    const answers = [true, false];
    await run("/result-form", { approve: async () => answers.shift()! }, [() => act({ action: "refresh" })]);
    expect(answers).toHaveLength(0);
    expect(received).toEqual(["/result"]);
  });
});

describe("a server that redirects to a site that is not allowed", () => {
  const go = (options: AgentOptions, page = "/go-away") => new Agent({
    llm: scriptedModel([() => act({ action: "navigate", url: base + page }), () => act({ action: "finish", answer: "done" })]),
    headless: true, policy: DEFAULT_POLICY, maxSteps: 3, allowDomains: ["127.0.0.1"], screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-rf-")), ...options,
  }).run("go");

  it("is stopped before that site hears from the browser", async () => {
    const result = await go({ nonInteractive: true });
    expect(visited).not.toContain("localhost /landed");
    expect(result.violation).toMatchObject({ stage: "network" });
    expect(result.violation?.url).toContain("//localhost:");
  });

  it("is opened once after a yes", async () => {
    const asked: string[] = [];
    const result = await go({ approve: yes(asked) });
    expect(asked[0]).toMatch(/^Allow opening http:\/\/localhost:\d+\/landed once\?$/);
    expect(visited.filter((v) => v === "localhost /landed")).toHaveLength(1);
    expect(result.success).toBe(true);
  });

  it("does not matter in a frame, as before", async () => {
    const result = await go({ nonInteractive: true }, "/framed");
    expect(result.success).toBe(true);
    expect(visited).toContain("localhost /landed");
  });
});

describe("between two steps", () => {
  // The form is sent 900 ms after the click, while the model is still thinking.
  const think: Reply = () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); return act({ action: "scroll", direction: "down", amount: 10 }); };
  const nonsense: Reply = () => "not JSON";
  it.each<[string, Reply[]]>([
    ["before an action", [think]],
    ["before the page is looked at again", [() => { think(""); return "not JSON"; }, nonsense, nonsense]],
  ])("a page that sends a form by itself is asked about, not waited for: %s", async (_name, during) => {
    const asked: string[] = [];
    const { result } = await run("/by-itself", { approve: yes(asked) }, during);
    expect(asked).toHaveLength(1);
    expect(received).toEqual(["/api/orders"]);
    expect(result.success).toBe(true);
  });
});
