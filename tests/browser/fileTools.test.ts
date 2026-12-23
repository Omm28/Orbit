import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, Browser, BrowserContext } from "playwright";
import { PageManager } from "../../src/browser/PageManager";
import { uploadFile } from "../../src/tools/UploadFile";
import { downloadFile } from "../../src/tools/DownloadFile";

let browser: Browser;
let context: BrowserContext;
beforeAll(async () => {
  browser = await chromium.launch();
  context = await browser.newContext({ acceptDownloads: true });
});
afterAll(async () => { await browser.close(); });

const tmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

describe("file tools", () => {
  it("uploads into a file input that sits inside an iframe", async () => {
    const pm = new PageManager(context, tmp("orbit-shots-"));
    const page = await pm.getPage();
    await page.setContent(`<iframe id="f" srcdoc="<input type='file' id='up'>"></iframe>`);
    await page.frameLocator("#f").locator("#up").waitFor();
    const input = (await pm.snapshot()).elements.find((e) => e.id === "up")!;

    const file = path.join(tmp("orbit-up-"), "resume.txt");
    fs.writeFileSync(file, "hello");
    await uploadFile(pm, input.orbitId, file);

    const name = await page.frameLocator("#f").locator("#up").evaluate((el: HTMLInputElement) => el.files?.[0]?.name);
    expect(name).toBe("resume.txt");
  });

  it("keeps a download inside the download folder even if the site suggests ../ in its name", async () => {
    const pm = new PageManager(context, tmp("orbit-shots-"));
    const page = await pm.getPage();
    await page.setContent(`<a id="dl" href="data:text/plain,owned" download="../../escape.txt">Download</a>`);
    const link = (await pm.snapshot()).elements.find((e) => e.id === "dl")!;

    const dir = path.join(tmp("orbit-dl-"), "downloads");
    const saved = await downloadFile(pm, link.orbitId, dir);

    expect(path.dirname(saved)).toBe(dir);
    expect(fs.readFileSync(saved, "utf8")).toBe("owned");
  });
});
