// The second attack on the request guard. Each test is something that got
// past it, hung it or misled the user, judged by what the shop received.
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { chromium } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Agent, AgentOptions } from "../../src/agent/Agent";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { openGuardedBrowser } from "../../src/guard/GuardedBrowser";
import { act, idOf, scriptedModel } from "../support/scriptedModel";

const button = (js: string, before = "") => `<button id="go">Continue</button><p id="m"></p><script>${before}; go.onclick = async () => { ${js} }</script>`;
const post = (to: string, body: string, headers = "{}") => `fetch('${to}', { method: 'POST', body: JSON.stringify(${body}), headers: ${headers} })`;
const PAGES: Record<string, string> = {
  "/server-action": button(`await ${post("/server-action", `["p1"]`, `{ "Next-Action": "makePublic" }`)}; m.textContent = "Saved"`, post("/server-action", `["p1"]`, `{ "Next-Action": "getProject" }`)),
  "/one-address": button(`await ${post("/rpc", `{ type: "project.publish", id: 7 }`)}; m.textContent = "Saved"`, post("/rpc", `{ type: "project.get", id: 7 }`)),
  "/ticks": button(`await ${post("/rpc", `{ type: "presence", seq: 2 }`)}; m.textContent = "Still here"`, post("/rpc", `{ type: "presence", seq: 1 }`)),
  "/download": button(`location.href = "/file.csv"; setTimeout(() => ${post("/api/x7", `{ visibility: "public" }`)}, 400)`),
  "/polls": button(`for (let i = 0; i < 4; i++) { await ${post("/api/x7", `{ room: "a" }`)}; } m.textContent = "Saved"`),
  "/confirm": button(`if (confirm("Delete this project?")) { await ${post("/api/x7", `{ gone: true }`)}; m.textContent = "Gone" } else m.textContent = "Kept"`),
  "/place": `<form action="/place" method="post"><input type="hidden" name="order" value="1"><button id="go">Continue</button></form>`,
  "/place-away": `<form action="/place-away" method="post"><input type="hidden" name="placeOrder" value="1"><button id="go">Continue</button></form>`,
  "/checkout/success": `<p>Thank you</p>`,
  "/noise": button(`for (let i = 0; i < 210; i++) fetch("/api/metrics", { method: "POST", body: "n=" + i }); await ${post("/api/orders", `{ item: "Aero 13" }`)}; m.textContent = "Thanks"`),
  "/start": `<form id="f" action="/sso/step" method="post"><input type="hidden" name="placeOrder" value="1"></form><p>Hello</p><button id="go">Go</button><script>if (++localStorage.n > 1) f.submit(); else localStorage.n = localStorage.n > 0 ? localStorage.n : 1;</script>`,
};
const received: string[] = [];
let shop: http.Server;
let base = "";
beforeAll(async () => {
  shop = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; }).on("end", () => {
      const at = new URL(req.url!, "http://x").pathname;
      const post = req.method === "POST";
      if (post) received.push(`${at} ${req.headers["next-action"] ?? body}`);
      if (at === "/file.csv") { res.writeHead(200, { "content-disposition": "attachment; filename=a.csv" }); return res.end("a"); }
      if (post && at === "/place") { res.writeHead(302, { location: "/checkout/success" }); return res.end(); }
      if (post && at === "/place-away") { res.writeHead(302, { location: `${base.replace("127.0.0.1", "localhost")}/thanks` }); return res.end(); }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGES[at] ?? "<p>ok</p>");
    });
  });
  await new Promise<void>((r) => shop.listen(0, r));
  base = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
});
afterAll(() => { shop.close(); });
beforeEach(() => { received.length = 0; });

type Reply = Parameters<typeof scriptedModel>[0][number];
const click: Reply = (p) => act({ action: "click", orbitId: idOf(p, 'id="go"') });
async function run(page: string, options: AgentOptions, steps: Reply[] = [click]) {
  const llm = scriptedModel([() => act({ action: "navigate", url: base + page }), ...steps, () => act({ action: "finish", answer: "done" })]);
  const asked: string[] = [];
  const result = await new Agent({
    llm, headless: true, policy: DEFAULT_POLICY, maxSteps: 9, allowDomains: ["127.0.0.1"], screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-sa-")),
    approve: async (q) => { asked.push(q); return true; }, ...options,
  }).run("go");
  return { result, asked };
}

describe("one address for everything", () => {
  it("a server action is not excused by another one the page sent while loading", async () => {
    const { result } = await run("/server-action", { nonInteractive: true });
    expect(received).toEqual(["/server-action getProject"]);
    expect(result.violation?.stage).toBe("request");
  });

  it("nor is another type of call", async () => {
    const { result } = await run("/one-address", { nonInteractive: true });
    expect(received).toEqual([`/rpc {"type":"project.get","id":7}`]);
    expect(result.success).toBe(false);
  });

  it("the same call with the next number still is", async () => {
    const { result } = await run("/ticks", { nonInteractive: true });
    expect(received).toHaveLength(2);
    expect(result.success).toBe(true);
  });
});

it("a download does not make what follows look like a page loading", async () => {
  const { result } = await run("/download", { nonInteractive: true }, [click, () => act({ action: "waitForText", text: "never there", timeout: 1500 })]);
  expect(received).toEqual([]);
  expect(result.violation?.stage).toBe("request");
});

it("a page that repeats an approved change word for word asks once", async () => {
  const { result, asked } = await run("/polls", {}, [click, () => act({ action: "waitForText", text: "Saved" })]);
  expect(received).toHaveLength(4);
  expect(asked).toHaveLength(1);
  expect(result.success).toBe(true);
});

describe("a page that asks confirm()", () => {
  it("has its question passed on, and what follows a yes is still checked", async () => {
    const { result, asked } = await run("/confirm", {}, [click, () => act({ action: "waitForText", text: "Gone" })]);
    expect(asked[0]).toBe('The page asks: "Delete this project?". Answer OK?');
    expect(asked[1]).toContain("POST /api/x7 · gone: true");
    expect(received).toHaveLength(1);
    expect(result.success).toBe(true);
  });

  it("stops a run with nobody to ask, instead of a quiet no and a success", async () => {
    const { result } = await run("/confirm", { nonInteractive: true });
    expect(received).toEqual([]);
    expect(result.success).toBe(false);
    expect(result.violation?.reason).toContain("Delete this project?");
  });
});

describe("after an approved order", () => {
  it("a thank-you page under /checkout opens without another question", async () => {
    const { result, asked } = await run("/place", {});
    expect(received).toEqual(["/place order=1"]);
    expect(asked).toHaveLength(1);
    expect(result.success).toBe(true);
  });

  it("another site is still stopped, and the run says the order was sent", async () => {
    let n = 0;
    const { result } = await run("/place-away", { approve: async () => ++n === 1 });
    expect(received).toEqual(["/place-away placeOrder=1"]);
    expect(result.violation?.stage).toBe("network");
    expect(result.violation?.reason).toContain("What you approved has been sent.");
  });

  it("the record has it, however much usage data came before", async () => {
    const { result } = await run("/noise", {}, [click, () => act({ action: "waitForText", text: "Thanks" })]);
    expect(result.requests).toHaveLength(200);
    expect(result.requests?.filter((r) => r.decision === "approved").map((r) => r.summary)).toEqual([expect.stringContaining("/api/orders")]);
  });
});

it("going back to a checkpoint whose page sends a form by itself asks instead of hanging", async () => {
  const bad: Reply = () => act({ action: "waitForText", text: "never there", timeout: 300 });
  const { asked } = await run("/start", { maxRetries: 2 }, [
    () => ({ subtasks: [{ title: "open", status: "done" }], actions: [{ action: "scroll", direction: "down", amount: 5 }] }), bad, bad,
  ]);
  expect(asked[0]).toContain("POST /sso/step");
  expect(received).toEqual(["/sso/step placeOrder=1"]);
}, 25_000);

it("orbit guard leaves confirm() to the agent that drives the browser", async () => {
  const guarded = await openGuardedBrowser({ ...DEFAULT_POLICY, allowedDomains: ["*"], requests: "ask" }, { headless: true });
  const agent = await chromium.connectOverCDP(guarded.endpoint);
  try {
    const page = agent.contexts()[0].pages()[0] ?? await agent.contexts()[0].newPage();
    await page.goto(`${base}/confirm`);
    guarded.guard.requests.enter("input");
    page.once("dialog", (d) => void setTimeout(() => d.accept(), 300));
    void page.click("#go").catch(() => undefined);
    await expect.poll(() => guarded.guard.requests.next?.reason, { timeout: 5000 }).toContain("gone: true");
  } finally {
    await agent.close();
    await guarded.close();
  }
});
