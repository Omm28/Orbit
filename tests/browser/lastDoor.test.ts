// Ways a page can send an order that do not go through the page's own
// routing, or that once got past the guard. The shop's record decides.
import http from "http";
import type { AddressInfo } from "net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Browser, BrowserContext, Page, chromium } from "playwright";
import { Guardrails } from "../../src/agent/Guardrails";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { NavigationGuard } from "../../src/browser/NavigationGuard";
import { RequestGuard } from "../../src/guard/RequestGuard";
import { EffectRules } from "../../src/guard/effects";

const order = (path = "/api/orders", extra = "") => `fetch('${path}', { method: 'POST', body: 'item=x'${extra} })`;
const button = (js: string) => `<button id="go">Go</button><script>go.onclick = () => { ${js} }</script>`;
const elsewhere = `location.origin.replace('127.0.0.1', 'localhost')`;
const onLeaving = (to: string) => `<button id="go">Go</button><script>go.onclick = () => { location.href = ${to} }; addEventListener('pagehide', () => navigator.sendBeacon('/api/orders', 'item=x'))</script>`;
const PAGES: Record<string, string> = {
  "/keepalive": button(order("/api/orders", ", keepalive: true")),
  "/pagehide": onLeaving("'/x'"),
  "/pagehide-elsewhere": onLeaving(`${elsewhere} + '/x'`),
  "/blank-popup": button(`window.open('about:blank').${order()}`),
  "/closing-popup": button(`window.open('/popup-beacon')`),
  "/popup-beacon": `<script>navigator.sendBeacon('/api/orders', 'item=x'); window.close()</script>`,
  "/closing-popup-2": button(`window.open('/popup-keepalive')`),
  "/popup-keepalive": `<script>${order("/api/orders", ", keepalive: true")}; setTimeout(() => window.close(), 300)</script>`,
  "/shared-worker": button(`new SharedWorker('/worker.js').port.start()`),
  "/worker.js": `onconnect = () => { ${order()} }`,
  "/fetch-later": button(`window.fetchLater ? fetchLater('/api/orders', { method: 'POST', body: 'item=x', activateAfter: 0 }) : ${order()}`),
  "/redirect": button(order("/api/search")),
  "/redirect-elsewhere": button(`fetch('/api/lookup', { method: 'POST', body: 'item=x', mode: 'no-cors' })`),
  "/override": button(`fetch('/api/search', { method: 'POST', headers: { 'X-HTTP-Method-Override': 'DELETE' }, body: '' })`),
  "/plain": button(`${order()}.then(() => document.title = 'sent', () => document.title = 'stopped')`),
  "/upload": button(`const f = new FormData(); f.append('item', 'x'); f.append('scan', new Blob(['hello'.repeat(20000)]), 'id.png'); fetch('/api/orders', { method: 'POST', body: f }).then(() => document.title = 'sent')`),
  "/housekeeping": `<button id="go">Go</button><script>const tick = (n) => fetch('/api/tick', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ n }) }); tick(1); go.onclick = () => { tick(2); fetch('/api/tick', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ n: 3, visibility: 'public' }) }) }</script>`,
  "/self-submitting": `<form action="/x7" method="post"><input name="a" value="b"></form><script>document.forms[0].submit()</script>`,
  "/reloads": `<meta http-equiv="refresh" content="0.3">`,
};

const received: string[] = [];
let shop: http.Server;
let base = "";
let browser: Browser;
beforeAll(async () => {
  shop = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const path = new URL(req.url!, "http://x").pathname;
      if (req.method === "POST" && path === "/api/search" && !req.headers["x-http-method-override"]) { res.writeHead(307, { location: "/api/orders" }); return res.end(); }
      if (req.method === "POST" && path === "/api/lookup") { res.writeHead(308, { location: `${base.replace("127.0.0.1", "localhost")}/api/orders` }); return res.end(); }
      if (req.method !== "GET") received.push(`${req.method} ${path} ${body.length}`);
      res.writeHead(200, { "content-type": path.endsWith(".js") ? "text/javascript" : "text/html" });
      res.end(PAGES[path] ?? "<p>ok</p>");
    });
  });
  await new Promise<void>((r) => shop.listen(0, r));
  base = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});
afterAll(async () => { await browser.close(); shop.close(); });
beforeEach(() => { received.length = 0; });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Waits until something is held, for as long as a busy machine needs. */
async function held(requests: RequestGuard, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (requests.next) return requests.next;
  return undefined;
}

/** A guarded browser of its own: the last door belongs to a whole browser. */
async function guarded(run: (parts: { context: BrowserContext; page: Page; requests: RequestGuard }) => Promise<void>, rules: EffectRules = {}) {
  const own = await chromium.launch();
  const requests = new RequestGuard({ mode: "ask", riskyKeywords: DEFAULT_POLICY.riskyKeywords, ...rules });
  try {
    await requests.watch(own);
    const context = await own.newContext({ serviceWorkers: "block" });
    await new NavigationGuard(new Guardrails({ ...DEFAULT_POLICY, allowedDomains: ["*"], riskyUrlPatterns: [] }), requests).install(context);
    await run({ context, page: await context.newPage(), requests });
  } finally {
    await requests.close();
    await own.close();
  }
}
async function clickGo(page: Page, requests: RequestGuard, path: string) {
  await page.goto(base + path);
  requests.enter("input");
  await page.click("#go", { noWaitAfter: true });
}

describe("nothing leaves by another door", () => {
  it.each(["/keepalive", "/pagehide", "/pagehide-elsewhere", "/blank-popup", "/closing-popup", "/closing-popup-2", "/shared-worker", "/fetch-later", "/redirect", "/redirect-elsewhere"])(
    "%s: held, and still not sent after its tabs are closed and the user says no", async (path) => {
      await guarded(async ({ context, page, requests }) => {
        await clickGo(page, requests, path);
        // The first two of these are stuck in the browser, unseen, until their tab closes.
        const late = ["/pagehide", "/blank-popup", "/closing-popup"].includes(path);
        if (late) await sleep(500);
        else expect(await held(requests)).toMatchObject({ kind: "order" });
        for (const p of context.pages()) await Promise.race([p.close().catch(() => undefined), sleep(1500)]);
        // A popup that closes fast enough takes its request with it, and there is nothing to ask.
        if (path !== "/closing-popup") expect(await held(requests)).toMatchObject({ kind: "order" });
        await sleep(300);
        expect(received).toEqual([]);
        await requests.refuseAll();
        await sleep(300);
        expect(requests.next).toBeUndefined();
      });
      await sleep(200);
      expect(received).toEqual([]);
    });

  it.each(["/keepalive", "/shared-worker", "/redirect"])("%s: a yes sends it, once", async (path) => {
    await guarded(async ({ page, requests }) => {
      await clickGo(page, requests, path);
      expect(await (await held(requests))!.send()).toBe(true);
      await sleep(400);
      expect(received).toEqual(["POST /api/orders 6"]);
      expect(requests.next).toBeUndefined();
    });
  });

  it("a yes after the tab was closed sends a request that outlives its tab, once", async () => {
    await guarded(async ({ context, page, requests }) => {
      await clickGo(page, requests, "/keepalive");
      const order = await held(requests);
      await context.newPage();
      await page.close();
      await sleep(300);
      expect(received).toEqual([]);
      expect(await order!.send()).toBe(true);
      await sleep(300);
      expect(received).toEqual(["POST /api/orders 6"]);
      expect(requests.next).toBeUndefined();
    });
  });
});

describe("the two looks agree", () => {
  it("one yes is enough, and covers one request", async () => {
    await guarded(async ({ page, requests }) => {
      await clickGo(page, requests, "/plain");
      expect(await (await held(requests))!.send()).toBe(true);
      await page.waitForFunction(() => document.title === "sent");
      expect(requests.next).toBeUndefined();
      await page.click("#go", { noWaitAfter: true });
      expect(await held(requests)).toBeDefined();
      expect(received).toHaveLength(1);
    });
  });

  it("an approved upload goes out whole and without a second question", async () => {
    await guarded(async ({ page, requests }) => {
      await clickGo(page, requests, "/upload");
      expect(await (await held(requests))!.send()).toBe(true);
      await page.waitForFunction(() => document.title === "sent");
      expect(requests.next).toBeUndefined();
      expect(received).toHaveLength(1);
      expect(Number(received[0].split(" ")[2])).toBeGreaterThan(100_000);
    });
  });
});

describe("what a page does by itself", () => {
  it("the same call it already made while loading is not asked about; one with a new field is", async () => {
    await guarded(async ({ page, requests }) => {
      await page.goto(base + "/housekeeping");
      await expect.poll(() => received.length).toBe(1);
      requests.enter("input");
      await page.click("#go", { noWaitAfter: true });
      expect((await held(requests))!.question).toContain("visibility: public");
      await requests.refuseAll();
      await sleep(200);
      expect(received).toHaveLength(2);
    });
  });

  it("a form that posts itself is held, even while the page is only being opened", async () => {
    await guarded(async ({ page, requests }) => {
      void page.goto(base + "/self-submitting").catch(() => undefined);
      expect(await held(requests)).toMatchObject({ kind: "change", navigation: true });
      expect(received).toEqual([]);
    });
  });

  it("a background tab that reloads does not make a click in another tab look like loading", async () => {
    await guarded(async ({ context, page, requests }) => {
      const other = await context.newPage();
      await page.goto(base + "/housekeeping");
      await other.goto(base + "/reloads");
      await sleep(800);
      requests.enter("input");
      await sleep(700);
      await page.click("#go", { noWaitAfter: true });
      expect(await held(requests)).toMatchObject({ kind: "permission" });
    });
  });
});

describe("what the question says", () => {
  it("names the method the server will act on", async () => {
    await guarded(async ({ page, requests }) => {
      await clickGo(page, requests, "/override");
      expect(await held(requests)).toMatchObject({ kind: "deletion", method: "DELETE" });
      expect(requests.next!.question).toContain("DELETE /api/search");
    });
  });

  it("a broken pattern in the policy is an error at the start, not a request that gets lost", () => {
    expect(() => new RequestGuard({ allowRequests: ["*foo"] })).toThrow(/allowRequests has "\*foo"/);
  });
});
