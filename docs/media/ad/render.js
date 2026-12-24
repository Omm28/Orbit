// Draws ad.html frame by frame and hands the frames to ffmpeg.
//   node docs/media/ad/render.js out.mp4 [soundtrack.wav]     the whole ad, 60 fps
//   node docs/media/ad/render.js stills <folder> 1.2 5 30.5   single frames, to check it
const { chromium } = require("playwright");
const { spawn, execFileSync } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path");
const FPS = 60, PARTS = 4;

async function open(browser) {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  page.on("pageerror", (e) => { console.error(e); process.exit(1); });
  await page.goto("file:///" + path.join(__dirname, "ad.html").replace(/\\/g, "/") + "#render");
  return { page, duration: await page.evaluate(() => window.ready) };
}

(async () => {
  const [out, ...rest] = process.argv.slice(2);
  const browser = await chromium.launch();
  if (out === "stills") {
    const { page } = await open(browser);
    for (const t of rest.slice(1)) { await page.evaluate((t) => seek(t), +t); await page.screenshot({ path: path.join(rest[0], `${(+t).toFixed(2).padStart(5, "0")}.png`) }); }
    return browser.close();
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-ad-"));
  await Promise.all(Array.from({ length: PARTS }, async (_, k) => {
    const own = await chromium.launch(), { page, duration } = await open(own), total = duration * FPS;
    const ff = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", FPS, "-c:v", "mjpeg", "-i", "-", "-c:v", "libx264", "-preset", "fast", "-crf", "10", "-pix_fmt", "yuv420p", path.join(dir, `${k}.mp4`)], { stdio: ["pipe", "inherit", "inherit"] });
    for (let f = Math.round(k * total / PARTS); f < Math.round((k + 1) * total / PARTS); f++) {
      await page.evaluate((t) => seek(t), f / FPS);
      if (!ff.stdin.write(await page.screenshot({ type: "jpeg", quality: 97 }))) await new Promise((r) => ff.stdin.once("drain", r));
    }
    ff.stdin.end(); await new Promise((r) => ff.on("close", r)); await own.close();
  }));
  await browser.close();
  fs.writeFileSync(path.join(dir, "list.txt"), Array.from({ length: PARTS }, (_, k) => `file '${k}.mp4'`).join("\n"));
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-i", path.join(dir, "list.txt"), ...(rest[0] ? ["-i", rest[0], "-af", "loudnorm=I=-14:TP=-1.5:LRA=11", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-shortest"] : []),
    "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-pix_fmt", "yuv420p", "-movflags", "+faststart", out], { stdio: "inherit" });
  fs.rmSync(dir, { recursive: true });
})();
