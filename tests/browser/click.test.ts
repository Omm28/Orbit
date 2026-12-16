import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, Browser, Page } from "playwright";
import { click } from "../../src/tools/Click";
import { Guardrails } from "../../src/agent/Guardrails";
import { DEFAULT_POLICY } from "../../src/agent/Policy";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser.close(); });

const guardrails = new Guardrails(DEFAULT_POLICY);

async function pageWith(body: string): Promise<{ page: Page; pm: any; clicks: () => Promise<string[]> }> {
  const page = await browser.newPage();
  await page.setContent(`
    <style>
      #overlay { position: fixed; inset: 0; background: rgba(0,0,0,.5); display: flex;
                 align-items: center; justify-content: center; gap: 8px; }
    </style>
    <script>window.clicks = [];</script>
    <button data-orbit-id="0" onclick="clicks.push('target')">Target</button>
    ${body}
  `);
  const pm = { getPage: async () => page, selfHealingCount: 0 };
  return { page, pm, clicks: () => page.evaluate(() => (window as any).clicks) };
}

const overlay = (buttons: string) => `
  <div id="overlay">${buttons}</div>
  <script>
    document.querySelectorAll('#overlay button').forEach((b) =>
      b.addEventListener('click', () => { clicks.push(b.textContent.trim()); document.getElementById('overlay').remove(); }));
  </script>`;

describe("click self-healing", () => {
  it("clicks normally when nothing is in the way", async () => {
    const { pm, clicks } = await pageWith("");
    await click(pm, 0, guardrails);
    expect(await clicks()).toEqual(["target"]);
    expect(pm.selfHealingCount).toBe(0);
  });

  it("prefers Reject over Accept to clear a cookie wall, then retries the click", async () => {
    const { pm, clicks } = await pageWith(overlay(`
      <div class="cookie-banner"><button>Accept all</button><button>Reject all</button></div>`));
    await click(pm, 0, guardrails);
    expect(await clicks()).toEqual(["Reject all", "target"]);
    expect(pm.selfHealingCount).toBe(1);
  });

  it("falls back to Accept when a cookie wall offers nothing else", async () => {
    const { pm, clicks } = await pageWith(overlay(`<div class="cookie-banner"><button>Accept cookies</button></div>`));
    await click(pm, 0, guardrails);
    expect(await clicks()).toEqual(["Accept cookies", "target"]);
  });

  it("will not click an overlay button the guardrails reject", async () => {
    const { pm, clicks } = await pageWith(overlay(`<button aria-label="Close">Subscribe now</button>`));
    await expect(click(pm, 0, guardrails)).rejects.toThrow(/intercepts pointer events/);
    expect(await clicks()).toEqual([]);
  });

  it("does not click anything else when the target simply does not exist", async () => {
    const { page, pm, clicks } = await pageWith(`<div class="cookie-banner"><button>Accept cookies</button></div>`);
    await page.evaluate(() => document.querySelector("[data-orbit-id]")!.removeAttribute("data-orbit-id"));
    await expect(click(pm, 0, guardrails)).rejects.toThrow();
    expect(await clicks()).toEqual([]);
  });
});
