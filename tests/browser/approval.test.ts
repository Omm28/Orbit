import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, Browser, BrowserContext } from "playwright";
import { Executor } from "../../src/agent/Executor";
import { Guardrails } from "../../src/agent/Guardrails";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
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
    const guardrails = new Guardrails(DEFAULT_POLICY);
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

describe("approval and the network guard", () => {
  // Fake sites: good.test is allowlisted, offsite.test is not. Routes added
  // before the guard run after it (Playwright tries the newest route first),
  // so a navigation the guard lets through is answered here.
  async function setup() {
    const ctx = await browser.newContext();
    await ctx.route(/^https:\/\/(good|offsite)\.test\//, (route) => {
      const url = route.request().url();
      const body = url.includes("redirect") ? `<script>location.href = "https://offsite.test/after-redirect"</script>landing`
        : `<title>${url}</title>page at ${url}`;
      return route.fulfill({ contentType: "text/html", body });
    });
    const guardrails = new Guardrails({ ...DEFAULT_POLICY, allowedDomains: ["good.test"] });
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

    const allowed = await executor.allowNavigation("https://offsite.test/next");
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
});
