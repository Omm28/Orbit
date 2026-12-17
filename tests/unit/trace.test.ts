import fs from "fs";
import os from "os";
import path from "path";
import { describe, expect, it } from "vitest";
import { TraceRecorder } from "../../src/trace/Trace";
import { renderTraceHtml } from "../../src/trace/renderTrace";

const snap = (url: string) => ({ url, title: "Shop", elements: [] });

function sampleTrace() {
  let t = 0;
  const rec = new TraceRecorder("Find the <b>price</b>", () => new Date(Date.UTC(2026, 11, 16, 0, 0, t++)));
  rec.startStep(1, snap("https://shop.test/"));
  rec.plan([{ title: "Open the shop", status: "done" }, { title: "Read the price", status: "in_progress" }]);
  rec.action({ action: { action: "click", orbitId: 3 }, outcome: "ok", url: "https://shop.test/item" });
  rec.startStep(2, snap("https://shop.test/item"));
  rec.action({ action: { action: "click", orbitId: 7 }, outcome: "blocked", guardrail: { stage: "pre-action", message: "Risky keyword \"buy\"" } });
  rec.note("Model request failed: 503");
  rec.end({ success: false, error: "blocked", violation: { stage: "pre-action", message: "Risky keyword \"buy\"" } });
  return rec;
}

describe("trace viewer", () => {
  it("shows the result, each step, the plan and the guardrail decision", () => {
    const html = renderTraceHtml(sampleTrace().trace);
    expect(html).toContain("Blocked by a guardrail");
    expect(html).toContain("Step 1");
    expect(html).toContain("Step 2");
    expect(html).toContain("Read the price");
    expect(html).toContain("Guardrail, pre-action: Risky keyword &quot;buy&quot;");
    expect(html).toContain("Model request failed: 503");
  });

  it("escapes page and task text so a trace cannot run script", () => {
    const rec = new TraceRecorder("<script>alert(1)</script>");
    rec.startStep(1, { url: "https://x.test/", title: "<img src=x onerror=alert(1)>", elements: [] });
    rec.end({ success: true });
    const html = renderTraceHtml(rec.trace);
    expect(html).not.toMatch(/<script>alert|<img src=x/);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("writes JSON and a self-contained HTML file with screenshots embedded", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-trace-"));
    const shot = path.join(dir, "shot.png");
    fs.writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const rec = new TraceRecorder("Open a page");
    rec.startStep(1, snap("https://x.test/"));
    rec.action({ action: { action: "refresh" }, outcome: "ok", screenshot: shot });
    rec.end({ success: true });
    const htmlPath = rec.write(path.join(dir, "traces"));

    const html = fs.readFileSync(htmlPath, "utf8");
    expect(html).toContain("data:image/png;base64,iVBORw==");
    expect(html).not.toContain(shot);
    const json = JSON.parse(fs.readFileSync(path.join(path.dirname(htmlPath), "trace.json"), "utf8"));
    expect(json.steps[0].actions[0].outcome).toBe("ok");
    expect(path.basename(path.dirname(htmlPath))).toMatch(/_open_a_page$/);
  });
});

describe("trace content", () => {
  it("shows the model's reason, the elements it saw and each action in words", () => {
    const rec = new TraceRecorder("Log in");
    rec.startStep(1, { url: "https://x.test/", title: "Login", elements: [
      { orbitId: 0, tag: "input", type: "password", placeholder: "Password", enabled: true },
      { orbitId: 1, tag: "button", text: "Log in", enabled: true },
    ] });
    rec.plan([], "The login form is open; filling it in.");
    rec.action({ action: { action: "click", orbitId: 1 }, description: 'click [1] "Log in"', outcome: "ok" });
    rec.end({ success: true });
    const html = renderTraceHtml(rec.trace);

    expect(html).toContain("The login form is open; filling it in.");
    expect(html).toContain("What the model saw: 2 numbered elements");
    expect(html).toContain("[0] input[password] &quot;Password&quot;");
    expect(html).toContain("click [1] &quot;Log in&quot;");
  });
});
