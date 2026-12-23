import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, Browser, BrowserContext } from "playwright";
import { Executor } from "../../src/agent/Executor";
import { Guardrails } from "../../src/agent/Guardrails";
import { TEST_POLICY } from "../support/policy";
import { PageManager } from "../../src/browser/PageManager";
import { NavigationGuard } from "../../src/browser/NavigationGuard";

let browser: Browser;
let context: BrowserContext;
beforeAll(async () => {
  browser = await chromium.launch();
  context = await browser.newContext();
});
afterAll(async () => { await browser.close(); });

describe("approving a blocked action", () => {
  it("blocks the click first, then runs it exactly once when approved", async () => {
    const guardrails = new Guardrails(TEST_POLICY);
    const navigationGuard = new NavigationGuard(guardrails);
    await navigationGuard.install(context);

    const pm = new PageManager(context, fs.mkdtempSync(path.join(os.tmpdir(), "orbit-shots-")));
    const page = await pm.getPage();
    await page.setContent(`<script>window.clicks = 0;</script><button onclick="clicks++">Delete account</button>`);
    const snapshot = await pm.snapshot();
    const button = snapshot.elements.find((e) => e.text === "Delete account")!;

    const executor = new Executor(pm, { guardrails, navigationGuard });

    const blocked = await executor.run({ action: "click", orbitId: button.orbitId }, snapshot);
    expect(blocked.violation?.stage).toBe("pre-action");
    expect(await page.evaluate(() => (window as any).clicks)).toBe(0);

    const approved = await executor.run({ action: "click", orbitId: button.orbitId }, snapshot, { approved: true });
    expect(approved.error).toBeUndefined();
    expect(await page.evaluate(() => (window as any).clicks)).toBe(1);
  });
});

describe("Enter in a form field", () => {
  it("does not submit a checkout form that a click on its button would not", async () => {
    const guardrails = new Guardrails(TEST_POLICY);
    const pm = new PageManager(context, fs.mkdtempSync(path.join(os.tmpdir(), "orbit-shots-")));
    const page = await pm.getPage();
    await page.setContent(`<script>window.submits = 0;</script>
      <form onsubmit="submits++; return false"><input name="card" placeholder="Card"><button>Place order</button></form>
      <form onsubmit="submits += 100; return false"><input name="q" placeholder="Search"><button>Find</button></form>`);
    const snapshot = await pm.snapshot();
    const card = snapshot.elements.find((e) => e.name === "card")!;
    const q = snapshot.elements.find((e) => e.name === "q")!;
    const executor = new Executor(pm, { guardrails, navigationGuard: new NavigationGuard(guardrails) });

    const blocked = await executor.run({ action: "press", orbitId: card.orbitId, key: "Enter" }, snapshot);
    expect(blocked.violation?.stage).toBe("pre-action");
    expect(await page.evaluate(() => (window as any).submits)).toBe(0);

    // A harmless form still submits.
    const search = await executor.run({ action: "press", orbitId: q.orbitId, key: "Enter" }, snapshot);
    expect(search.violation).toBeUndefined();
    expect(await page.evaluate(() => (window as any).submits)).toBe(100);

    // Approved, the checkout form submits.
    await executor.run({ action: "press", orbitId: card.orbitId, key: "Enter" }, snapshot, { approved: true });
    expect(await page.evaluate(() => (window as any).submits)).toBe(101);
  });
});

describe("approval and the network guard", () => {
  // Fake sites: good.test is allowlisted, offsite.test is not. Routes added
  // before the guard run after it (Playwright tries the newest route first),
  // so a navigation the guard lets through is answered here.
  async function setup() {
    const ctx = await browser.newContext();
    await ctx.route(/^https:\/\/(good|offsite)\.test\//, (route) => {
      const url = route.request().url();
      const request = route.request();
      const body = url.includes("redirect") ? `<script>location.href = "https://offsite.test/after-redirect"</script>landing`
        : `<title>${url}</title>${request.method()} ${url} ${request.postData() ?? ""}`;
      return route.fulfill({ contentType: "text/html", body });
    });
    const guardrails = new Guardrails({ ...TEST_POLICY, allowedDomains: ["good.test"] });
    const navigationGuard = new NavigationGuard(guardrails);
    await navigationGuard.install(ctx);
    const pm = new PageManager(ctx, fs.mkdtempSync(path.join(os.tmpdir(), "orbit-shots-")));
    const executor = new Executor(pm, { guardrails, navigationGuard });
    const page = await pm.getPage();
    await page.goto("https://good.test/start");
    return { ctx, pm, page, executor };
  }

  it("approving a network block loads that page once and does not repeat the click", async () => {
    const { ctx, pm, page, executor } = await setup();
    // Counted on the Node side: a blocked navigation leaves Chrome's error
    // page, which would wipe a counter kept in the page.
    let saves = 0;
    await page.exposeFunction("save", () => { saves++; });
    await page.setContent(`<button onclick="save().then(() => { location.href='https://offsite.test/next' })">Save and continue</button>`);
    const snap = await pm.snapshot();
    const click = { action: "click" as const, orbitId: snap.elements[0].orbitId };

    const blocked = await executor.run(click, snap);
    expect(blocked.violation?.stage).toBe("network");
    expect(blocked.violation?.url).toBe("https://offsite.test/next");
    expect(saves).toBe(1);

    const allowed = await executor.allowNavigation({ url: blocked.violation!.url!, method: blocked.violation!.method }, { action: click, snapshot: snap });
    expect(allowed.violation).toBeUndefined();
    expect(page.url()).toBe("https://offsite.test/next");
    expect(saves).toBe(1);
    await ctx.close();
  });

  it("does not blame an action for a navigation the page started on its own", async () => {
    const { ctx, pm, page, executor } = await setup();
    await page.setContent(`<script>setTimeout(() => { location.href = "https://offsite.test/timer"; }, 50);</script><p>hi</p>`);
    await page.waitForTimeout(400);
    const result = await executor.run({ action: "scroll", direction: "down", amount: 100 }, await pm.snapshot());
    expect(result.violation).toBeUndefined();
    await ctx.close();
  });

  it("keeps guarding after an approved action: a redirect from the page it opened is still blocked", async () => {
    const { ctx, pm, page, executor } = await setup();
    await page.setContent(`<button onclick="location.href='https://good.test/redirect'">Delete account</button>`);
    const snap = await pm.snapshot();
    const click = { action: "click" as const, orbitId: snap.elements[0].orbitId };

    expect((await executor.run(click, snap)).violation?.stage).toBe("pre-action");
    const approved = await executor.run(click, snap, { approved: true });
    expect(approved.violation?.stage).toBe("network");
    expect(approved.violation?.url).toBe("https://offsite.test/after-redirect");
    expect(page.url()).not.toContain("offsite.test");
    await ctx.close();
  });

  it("approving a navigate to another site loads it without asking again, and still checks where it redirects", async () => {
    const { ctx, pm, executor, page } = await setup();
    const snap = await pm.snapshot();
    // No trailing slash: the browser requests "https://offsite.test/".
    const open = { action: "navigate" as const, url: "https://offsite.test" };
    expect((await executor.run(open, snap)).violation?.stage).toBe("pre-action");
    const approved = await executor.run(open, snap, { approved: true });
    expect(approved.violation).toBeUndefined();
    expect(page.url()).toBe("https://offsite.test/");

    const toRedirect = { action: "navigate" as const, url: "https://offsite.test/redirect" };
    const redirected = await executor.run(toRedirect, snap, { approved: true });
    expect(redirected.violation?.stage).toBe("network");
    expect(redirected.violation?.url).toBe("https://offsite.test/after-redirect");
    await ctx.close();
  });

  it("approving a risky click does not also approve the page it opens: a checkout elsewhere still asks", async () => {
    const { ctx, pm, page, executor } = await setup();
    await page.setContent(`<form method="post" action="https://offsite.test/checkout"><button>Buy now</button></form>`);
    const snap = await pm.snapshot();
    const buy = { action: "click" as const, orbitId: snap.elements[0].orbitId };

    expect((await executor.run(buy, snap)).violation?.stage).toBe("pre-action");
    const approved = await executor.run(buy, snap, { approved: true });
    expect(approved.violation?.stage).toBe("network");
    expect(approved.violation?.url).toBe("https://offsite.test/checkout");
    expect(await page.textContent("body")).not.toContain("POST https://offsite.test/checkout");
    await ctx.close();
  });

  it("approving a blocked form POST goes back to the form and sends it as filled in", async () => {
    const { ctx, pm, page, executor } = await setup();
    // Answered before the guard runs (newest route first); good.test is allowed anyway.
    await ctx.route("https://good.test/form", (route) => route.fulfill({
      contentType: "text/html",
      body: `<form method="post" action="https://offsite.test/submit"><input name="q"><button>Send</button></form>`,
    }));
    await page.goto("https://good.test/form");
    await page.fill("input[name=q]", "hello");
    const snap = await pm.snapshot();
    const click = { action: "click" as const, orbitId: snap.elements.find((e) => e.tag === "button")!.orbitId };

    const blocked = await executor.run(click, snap);
    expect(blocked.violation?.stage).toBe("network");
    expect(blocked.violation?.method).toBe("POST");

    // As the agent does after a yes: no reload by hand.
    const allowed = await executor.allowNavigation({ url: blocked.violation!.url!, method: blocked.violation!.method }, { action: click, snapshot: snap });
    expect(allowed.error).toBeUndefined();
    expect(await page.textContent("body")).toContain("POST https://offsite.test/submit q=hello");
    await ctx.close();
  });

  it("still checks where an approved navigation ends up: a server redirect elsewhere is flagged", async () => {
    // A real server: Playwright routing does not see server-side redirects,
    // which is exactly the gap the post-action check covers.
    const server = http.createServer((req, res) => {
      if (req.url === "/server-redirect") { res.writeHead(302, { location: "/landed" }); res.end(); return; }
      res.writeHead(200, { "content-type": "text/html" }); res.end("<p>landed</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const { ctx, executor } = await setup();
    try {
      const url = `http://127.0.0.1:${port}/server-redirect`;
      const allowed = await executor.allowNavigation(
        { url, method: "GET" },
        { action: { action: "navigate", url }, snapshot: { url: "", title: "", elements: [] } },
      );
      expect(allowed.snapshot?.url).toBe(`http://127.0.0.1:${port}/landed`);
      expect(allowed.violation?.stage).toBe("post-action");
    } finally {
      await ctx.close();
      server.close();
    }
  });
});
