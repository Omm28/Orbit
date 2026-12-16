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
