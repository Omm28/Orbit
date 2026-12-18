// Renders promo.html frame by frame into PNGs: render(t) for each t, then a
// screenshot. Usage: node docs/media/promo/render-frames.js <outDir> [fps]
const path = require("path");
const fs = require("fs");
const { pathToFileURL } = require("url");
const { chromium } = require("playwright");

(async () => {
  const out = path.resolve(process.argv[2] || "frames");
  const fps = Number(process.argv[3] || 25);
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 675 } });
  await page.goto(pathToFileURL(path.join(__dirname, "promo.html")).href + "?capture");
  // Fonts load from Google Fonts; element positions are measured after.
  await page.evaluate(() => window.orbitReady);
  const duration = await page.evaluate(() => window.DURATION);
  // The GIF's first frame is the one GitHub shows before it plays: start
  // just after the loop's fade-in, so that frame is the store, not a blank.
  const poster = await page.evaluate(() => window.POSTER ?? 0);
  const stage = page.locator("#stage");
  const total = Math.round(duration * fps);
  for (let i = 0; i < total; i++) {
    await page.evaluate((t) => window.render(t), (i / fps + poster) % duration);
    await stage.screenshot({ path: path.join(out, `f${String(i).padStart(4, "0")}.png`) });
  }
  await browser.close();
  console.log(`${total} frames → ${out}`);
})();
