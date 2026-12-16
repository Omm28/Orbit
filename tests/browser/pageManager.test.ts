import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, Browser, BrowserContext } from "playwright";
import { PageManager } from "../../src/browser/PageManager";

let browser: Browser;
let context: BrowserContext;
beforeAll(async () => {
  browser = await chromium.launch();
  context = await browser.newContext();
});
afterAll(async () => { await browser.close(); });

const newManager = () => new PageManager(context, fs.mkdtempSync(path.join(os.tmpdir(), "orbit-pm-")));

describe("PageManager.snapshot", () => {
  it("reports the ticked state of checkboxes, radios and ARIA checkboxes instead of their value", async () => {
    const pm = newManager();
    const page = await pm.getPage();
    await page.setContent(`
      <input type="checkbox" id="a">
      <input type="checkbox" id="b" checked>
      <input type="radio" id="r" checked>
      <div role="checkbox" id="c" aria-checked="true" tabindex="0">Remember me</div>
      <input type="text" id="t" value="hello">`);

    const byId = Object.fromEntries((await pm.snapshot()).elements.map((e) => [e.id, e]));
    expect(byId.a.checked).toBe(false);
    expect(byId.b.checked).toBe(true);
    expect(byId.r.checked).toBe(true);
    expect(byId.c.checked).toBe(true);
    expect(byId.a.value).toBeUndefined();
    expect(byId.t.checked).toBeUndefined();
    expect(byId.t.value).toBe("hello");
  });

  it("finds elements in the page, in shadow roots and in same-origin iframes, each once", async () => {
    const pm = newManager();
    const page = await pm.getPage();
    await page.setContent(`
      <button>Main</button>
      <div id="host"></div>
      <iframe id="frame"></iframe>
      <script>
        const root = document.getElementById("host").attachShadow({ mode: "open" });
        root.innerHTML = '<button>In shadow</button>';
        document.getElementById("frame").srcdoc = '<button>In iframe</button>';
      </script>`);
    await page.frameLocator("#frame").getByText("In iframe").waitFor();

    const snap = await pm.snapshot();
    const texts = snap.elements.map((e) => e.text);

    expect(texts).toEqual(expect.arrayContaining(["Main", "In shadow", "In iframe"]));
    const ids = snap.elements.map((e) => e.orbitId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("scans a page with thousands of interactive elements quickly", async () => {
    const pm = newManager();
    const page = await pm.getPage();
    await page.setContent(
      Array.from({ length: 5000 }, (_, i) => `<a href="#${i}" tabindex="0">Link ${i}</a>`).join(" "),
    );

    const started = Date.now();
    const snap = await pm.snapshot();
    const elapsed = Date.now() - started;

    // The prompt is capped at 80 elements; the scan behind it must not crawl.
    expect(snap.elements).toHaveLength(80);
    expect(elapsed).toBeLessThan(5000);
  });
});
