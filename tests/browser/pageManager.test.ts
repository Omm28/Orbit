import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, Browser, BrowserContext } from "playwright";
import { PageManager } from "../../src/browser/PageManager";
import { Secrets } from "../../src/agent/secrets";

let browser: Browser;
let context: BrowserContext;
beforeAll(async () => {
  browser = await chromium.launch();
  context = await browser.newContext();
});
afterAll(async () => { await browser.close(); });

const newManager = () => new PageManager(context, fs.mkdtempSync(path.join(os.tmpdir(), "orbit-pm-")));

describe("PageManager.snapshot", () => {
  it("reads text in shadow roots, iframes and below the fold for the guardrails, and only the viewport for the model", async () => {
    const pm = newManager();
    const page = await pm.getPage();
    await page.setViewportSize({ width: 800, height: 600 });
    await page.setContent(`
      <p>Top of page</p>
      <div id="host"></div>
      <iframe id="f" srcdoc="<p>Inside the frame</p>"></iframe>
      <div style="height: 3000px"></div>
      <p>Far below: payment successful</p>
      <p style="display:none">hidden text</p>
      <div style="display:none"><p>Order confirmed in a hidden template</p></div>
      <div style="visibility:hidden"><span>invisible span</span></div>
      <script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<span>Order confirmed</span>";</script>`);
    await page.frameLocator("#f").getByText("Inside the frame").waitFor();

    const snap = await pm.snapshot();
    expect(snap.textContent).toContain("Order confirmed");
    expect(snap.textContent).toContain("Inside the frame");
    expect(snap.textContent).not.toContain("Far below");
    expect(snap.pageText).toContain("Far below: payment successful");
    expect(snap.pageText).not.toContain("hidden text");
    expect(snap.pageText).not.toContain("hidden template");
    expect(snap.pageText).not.toContain("invisible span");
  });

  it("removes ids from the previous snapshot inside shadow roots, so an id can only mean one element", async () => {
    const pm = newManager();
    const page = await pm.getPage();
    await page.setContent(`
      <div id="a"></div><div id="b"></div>
      <script>
        document.getElementById("a").attachShadow({ mode: "open" }).innerHTML = '<button>Delete account</button>';
        document.getElementById("b").attachShadow({ mode: "open" }).innerHTML =
          Array.from({ length: 100 }, (_, i) => '<a href="#' + i + '">Link ' + i + '</a><br>').join("");
      </script>`);

    // The first snapshot ranks the delete button first; the second ranks a
    // link first and leaves the button past the 80-element cap.
    const first = await pm.snapshot("delete account");
    expect(first.elements[0].text).toBe("Delete account");
    const second = await pm.snapshot("open link 7");
    expect(second.elements.some((e) => e.text === "Delete account")).toBe(false);

    const holders = await page.evaluate(() => {
      const out: string[] = [];
      const walk = (root: Document | ShadowRoot) => {
        root.querySelectorAll('[data-orbit-id="0"]').forEach((el) => out.push((el as HTMLElement).innerText));
        root.querySelectorAll("*").forEach((el) => el.shadowRoot && walk(el.shadowRoot));
      };
      walk(document);
      return out;
    });
    expect(holders).toEqual([second.elements[0].text]);
  });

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

describe("PageManager with a {{secret}}", () => {
  const SECRET = "tok-hunter2-secret";

  it("hides it in screenshots, and keeps the snapshot as the page is (the output layers mask it)", async () => {
    process.env.ORBIT_TEST_TOKEN = SECRET;
    const secrets = Secrets.fromTask("Paste {{secret:ORBIT_TEST_TOKEN}}");
    delete process.env.ORBIT_TEST_TOKEN;
    const pm = new PageManager(context, fs.mkdtempSync(path.join(os.tmpdir(), "orbit-pm-")), secrets);
    const page = await pm.getPage();
    // The page's own !important rule must not undo the hiding.
    await page.goto(`data:text/html,<style>input{-webkit-text-security:none !important}</style><title>Token ${SECRET}</title><input id="t" value="${SECRET}"><p id="p">Your token is ${SECRET}</p><p id="split"><b>${SECRET.slice(0, 7)}</b>${SECRET.slice(7)}</p><div id="h"></div>`
      + `<script>document.getElementById("h").attachShadow({mode:"open"}).innerHTML="<b>${SECRET}</b>"</script>`);
    await page.evaluate((s) => history.replaceState(null, "", "#token=" + s), SECRET);

    const snap = await pm.snapshot();
    // Checkpoints and the guardrails need the real URL; masking happens where text leaves Orbit.
    expect(snap.url).toContain(SECRET);

    // What the page looked like at the moment each picture was taken.
    const atShot: unknown[] = [];
    const real = page.screenshot.bind(page);
    (page as any).screenshot = async (options: any) => {
      atShot.push(await page.evaluate(() => ({
        field: getComputedStyle(document.getElementById("t")!).getPropertyValue("-webkit-text-security"),
        text: document.getElementById("p")!.textContent,
        shadow: document.getElementById("h")!.shadowRoot!.textContent,
        split: getComputedStyle(document.getElementById("split")!).filter,
      })));
      return real(options);
    };
    await pm.takeScreenshot();
    await pm.screenshotForModel();
    for (const seen of atShot) expect(seen).toEqual({ field: "disc", text: "Your token is ••••••", shadow: "••••••", split: "blur(6px)" });

    // And put back afterwards: the page itself is not changed.
    expect(await page.evaluate(() => [(document.getElementById("t") as HTMLInputElement).value, document.getElementById("p")!.textContent,
      getComputedStyle(document.getElementById("t")!).getPropertyValue("-webkit-text-security")]))
      .toEqual([SECRET, `Your token is ${SECRET}`, "none"]);
  });
});
