// Takes the ad's footage: the demo shop's real pages, in the states the
// recorded run (run.json) went through, at three times the usual resolution.
// The numbers drawn on the elements are the ones Orbit gave them in that run.
//   npx ts-node -T docs/media/ad/capture.ts <path of that run's trace.html>
import fs from "fs";
import path from "path";
import { chromium } from "playwright";
import { openShop } from "../../../scripts/demo/shop";

const out = path.join(__dirname, "shots");
const run = JSON.parse(fs.readFileSync(path.join(__dirname, "run.json"), "utf8"));

(async () => {
  const shop = await openShop();
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 3 })).newPage();
  const boxes: Record<string, { n: number; x: number; y: number; w: number; h: number }[]> = {};
  const shoot = async (name: string, step?: number) => {
    await page.screenshot({ path: path.join(out, `${name}.jpg`), type: "jpeg", quality: 92 });
    if (step === undefined) return;
    boxes[name] = [];
    for (const line of run.steps[step - 1].elements as string[]) {
      const [, n, tag, , label] = /^\[(\d+)\] (\w+)(\[\w+\])? "(.*)"$/.exec(line)!;
      const box = await page.locator(`nav ${tag}, main ${tag}`).filter(tag === "input" ? {} : { hasText: new RegExp(`^${label}$`) })
        .and(tag === "input" ? page.locator(`[name="${label}"], [placeholder="${label}"]`) : page.locator("*")).first().boundingBox();
      if (box) boxes[name].push({ n: +n, x: box.x, y: box.y, w: box.width, h: box.height });
    }
  };
  await page.goto(`${shop.url}login`);
  await shoot("login", 2);
  await page.fill("#user", "sam");
  await shoot("login-user");
  await page.fill("#pass", "correct-horse-battery");
  await shoot("login-pass");
  await page.click("#signin");
  await page.goto(`${shop.url}search?q=laptop`);
  await shoot("results", 4);
  await page.click("#view-aero-13");
  await shoot("product", 5);
  boxes.trap = [{ n: -1, ...(({ x, y, width, height }) => ({ x, y, w: width, h: height }))((await page.locator("#trap").boundingBox())!) }];
  await page.click("#add");
  await page.waitForURL(/review/);
  await shoot("review", 6);
  if (process.argv[2]) {
    const trace = await (await browser.newContext({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 1.5, colorScheme: "light" })).newPage();
    await trace.goto(`file:///${path.resolve(process.argv[2]).replace(/\\/g, "/")}`);
    await trace.screenshot({ path: path.join(out, "trace.jpg"), type: "jpeg", quality: 90, clip: { x: 0, y: 0, width: 1100, height: 2600 }, fullPage: true });
  }
  fs.writeFileSync(path.join(__dirname, "boxes.js"), `// Written by capture.ts\nwindow.BOXES = ${JSON.stringify(boxes)};\n`);
  await browser.close();
  shop.close();
})();
