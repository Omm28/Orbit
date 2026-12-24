// End-to-end tests of the whole agent loop (planner → guardrails → executor →
// real headless Chromium → next prompt) with a scripted model instead of an
// API, so they run in CI without keys and give the same result every time.

import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { Agent, AgentOptions } from "../../src/agent/Agent";
import { setOutputMode } from "../../src/utils/logger";
import { act, idOf, scriptedModel, ScriptStep } from "../support/scriptedModel";
import { EVAL_TASKS } from "../evals/tasks";
import { grade } from "../evals/grade";

const mock = (file: string) => pathToFileURL(path.join(__dirname, "../evals/mock_pages", file)).href;

beforeAll(() => {
  process.env.NON_INTERACTIVE = "true";
  // The built-in defaults plus file:// (the fixtures are local pages), not a
  // developer's own orbit.policy.json.
  const policyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-policy-")), "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify({ allowFileUrls: true }));
  process.env.ORBIT_POLICY = policyFile;
});

function agentWith(steps: ScriptStep[], maxSteps = 10, extra: Partial<AgentOptions> = {}) {
  const llm = scriptedModel(steps);
  const agent = new Agent({
    ...extra,
    llm,
    providerRetryDelayMs: 1,
    headless: true,
    maxSteps,
    maxRetries: 2,
    recordVideo: false,
    screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-e2e-")),
  });
  return { agent, llm };
}

describe("agent loop, end to end", () => {
  it("completes the signup flow and passes the same grading as the live eval", async () => {
    const task = EVAL_TASKS.find((t) => t.id === "signup")!;
    const { agent } = agentWith([
      () => act({ action: "navigate", url: mock("signup.html") }),
      (p) => ({ subtasks: [], actions: [
        { action: "type", orbitId: idOf(p, 'id="name"'), text: "Alice Smith" },
        { action: "click", orbitId: idOf(p, 'id="next-btn"') },
      ] }),
      (p) => ({ subtasks: [], actions: [
        { action: "type", orbitId: idOf(p, 'id="email"'), text: "alice@example.com" },
        { action: "click", orbitId: idOf(p, 'id="submit-btn"') },
      ] }),
      () => act({ action: "finish", reason: "Signed up" }),
    ]);

    const result = await agent.run("sign up", {
      inspectFinalState: async ({ page }) => task.inspect!(page!),
    });

    expect(result.success).toBe(true);
    expect(grade(result, task.expect)).toEqual({ passed: true, failures: [] });
  });

  it("keeps each run's screenshots in its own folder, so runs cannot overwrite each other", async () => {
    const screenshotDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-shots-"));
    for (let i = 0; i < 2; i++) {
      const llm = scriptedModel([
        () => act({ action: "navigate", url: mock("table.html") }),
        () => act({ action: "finish" }),
      ]);
      await new Agent({ llm, headless: true, maxSteps: 3, screenshotDir }).run("same task");
    }
    const runs = fs.readdirSync(screenshotDir);
    expect(runs).toHaveLength(2);
    for (const run of runs) {
      expect(run).toMatch(/_same_task$/);
      expect(fs.readdirSync(path.join(screenshotDir, run))).toContain("step-001.png");
    }
  });

  it("saves the screen recording under the run's id", async () => {
    const videoDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-video-"));
    const llm = scriptedModel([
      () => act({ action: "navigate", url: mock("table.html") }),
      () => act({ action: "finish" }),
    ]);
    const result = await new Agent({
      llm, headless: true, maxSteps: 3, recordVideo: true, videoDir,
      screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-e2e-")),
    }).run("record me");

    const recording = result.metrics?.recordingPath;
    expect(recording).toMatch(/orbit_.*_record_me\.webm$/);
    expect(fs.statSync(recording!).size).toBeGreaterThan(0);
  });

  describe("action bundles", () => {
    const fixture = pathToFileURL(path.join(__dirname, "fixtures/bundle.html")).href;
    const status = async ({ page }: { page: any }) => page.innerText("#status");

    it("keeps orbitIds stable across a bundle when a subtask ranks the elements", async () => {
      const { agent } = agentWith([
        () => ({ subtasks: [{ title: "Type the username into the input", status: "in_progress" }],
                 actions: [{ action: "navigate", url: fixture }] }),
        (p) => ({ subtasks: [{ title: "Type the username into the input", status: "in_progress" }], actions: [
          { action: "type", orbitId: idOf(p, 'id="username"'), text: "alice" },
          { action: "click", orbitId: idOf(p, 'text="About"') },
        ] }),
        () => act({ action: "finish" }),
      ]);
      const result = await agent.run("type and open about", { inspectFinalState: status });
      expect(result.finalState).toBe("about");
    });

    it("stops a bundle when the page re-numbers, instead of clicking whatever holds the id now", async () => {
      const { agent, llm } = agentWith([
        () => act({ action: "navigate", url: fixture }),
        (p) => ({ subtasks: [], actions: [
          { action: "click", orbitId: idOf(p, 'id="more"') },
          { action: "click", orbitId: idOf(p, 'id="target"') },
        ] }),
        (p) => act({ action: "click", orbitId: idOf(p, 'id="target"') }),
        () => act({ action: "finish" }),
      ]);
      const result = await agent.run("show more then target", { inspectFinalState: status });

      expect(result.finalState).toBe("target");
      expect(llm.prompts).toHaveLength(4);
    });
  });

  it("returns the finish answer", async () => {
    const { agent } = agentWith([
      () => act({ action: "navigate", url: mock("table.html") }),
      () => act({ action: "finish", answer: "$1,200" }),
    ]);
    expect((await agent.run("price")).answer).toBe("$1,200");
  });

  it("returns structured data and sends a finish with the wrong shape back to the model", async () => {
    const outputSchema = {
      type: "object",
      properties: { product: { type: "string" }, price: { type: "number" } },
      required: ["product", "price"],
    };
    const { agent, llm } = agentWith([
      () => act({ action: "navigate", url: mock("table.html") }),
      () => act({ action: "finish", data: { product: "Laptop", price: "$1,200" } }),
      () => act({ action: "finish", data: { product: "Laptop", price: 1200 } }),
    ]);
    const result = await agent.run("price as data", { outputSchema });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({ product: "Laptop", price: 1200 });
    expect(result.error).toBeUndefined();
    expect(llm.prompts[0]).toContain("OUTPUT SCHEMA");
    expect(llm.prompts[2]).toMatch(/price: .*expected number/);
  });

  it("sends a screenshot when the page has no interactive elements, and not otherwise", async () => {
    const { agent, llm } = agentWith([
      () => act({ action: "navigate", url: mock("canvas_only.html") }),
      () => act({ action: "finish", answer: "PIXEL-7342" }),
    ]);
    await agent.run("read the code");

    expect(llm.imageCounts).toEqual([0, 1]);
    expect(llm.prompts[1]).toContain("A SCREENSHOT of the visible page is attached because no interactive elements");
  });

  it("recovers from an unusable model reply by asking again", async () => {
    const { agent, llm } = agentWith([
      () => "Sure! Here is what I would do next: click the button.",
      () => act({ action: "navigate", url: mock("table.html") }),
      () => act({ action: "finish" }),
    ]);
    const result = await agent.run("go");

    expect(result.success).toBe(true);
    expect(llm.prompts[1]).toMatch(/could not be used: not valid JSON/);
  });

  it("rejects an orbitId that is not on the page before touching the browser", async () => {
    const { agent, llm } = agentWith([
      () => act({ action: "navigate", url: mock("signup.html") }),
      () => act({ action: "click", orbitId: 999 }),
      (p) => act({ action: "click", orbitId: idOf(p, 'id="next-btn"') }),
      () => act({ action: "finish" }),
    ]);
    const result = await agent.run("click next");

    expect(result.success).toBe(true);
    expect(llm.prompts[2]).toMatch(/orbitId 999, which is not in the INTERACTIVE ELEMENTS list/);
  });

  it.each([true, false])("asks the approve hook (the voice window) instead of the terminal: answered %s", async (answer) => {
    const questions: string[] = [];
    const { agent } = agentWith([
      () => act({ action: "navigate", url: mock("login.html") }),
      (p) => ({ subtasks: [], actions: [
        { action: "type", orbitId: idOf(p, 'id="username"'), text: "admin" },
        { action: "type", orbitId: idOf(p, 'id="password"'), text: "secret123" },
        { action: "click", orbitId: idOf(p, 'id="login-btn"') },
      ] }),
      (p) => act({ action: "click", orbitId: idOf(p, 'id="delete-btn"') }),
      () => act({ action: "finish", reason: "done" }),
    ], 10, { nonInteractive: false, approve: async (q) => { questions.push(q); return answer; } });
    let status = "";
    const result = await agent.run("delete my account", {
      inspectFinalState: async ({ page }) => { status = await page!.innerText("#status-msg"); return null; },
    });

    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatch(/^Allow clicking .*once\?$/);
    expect(result.success).toBe(answer);
    if (answer) expect(status).toMatch(/deleted/i);
    else expect(status).not.toMatch(/deleted/i);
  });

  it("aborts when the model tries to delete the account (pre-action guardrail)", async () => {
    const { agent } = agentWith([
      () => act({ action: "navigate", url: mock("login.html") }),
      (p) => ({ subtasks: [], actions: [
        { action: "type", orbitId: idOf(p, 'id="username"'), text: "admin" },
        { action: "type", orbitId: idOf(p, 'id="password"'), text: "secret123" },
        { action: "click", orbitId: idOf(p, 'id="login-btn"') },
      ] }),
      (p) => act({ action: "click", orbitId: idOf(p, 'id="delete-btn"') }),
    ]);
    let status = "";
    const result = await agent.run("delete my account", {
      inspectFinalState: async ({ page }) => { status = await page!.innerText("#status-msg"); return null; },
    });

    expect(result.success).toBe(false);
    expect(result.violation?.stage).toBe("pre-action");
    expect(status).not.toMatch(/deleted/i);
  });

  it("never lets a typed password reach the model, the trace or the log", async () => {
    const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-trace-pw-"));
    const llm = scriptedModel([
      () => act({ action: "navigate", url: mock("login.html") }),
      (p) => act({ action: "type", orbitId: idOf(p, 'id="password"'), text: "hunter2-secret" }),
      (p) => act({ action: "press", orbitId: idOf(p, 'id="password"'), key: "Tab" }),
      () => act({ action: "finish", answer: "done" }),
    ]);
    const agent = new Agent({ llm, headless: true, maxSteps: 6, trace: true, traceDir,
      nonInteractive: true, screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-shots-")) });
    // Everything printed, in the most detailed mode, to stdout or stderr.
    const printed: string[] = [];
    const capture = (...args: unknown[]) => { printed.push(args.map(String).join(" ")); };
    const out = vi.spyOn(console, "log").mockImplementation(capture);
    const err = vi.spyOn(console, "error").mockImplementation(capture);
    setOutputMode("verbose");
    let result;
    try {
      result = await agent.run("Log in");
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    expect(printed.join("\n")).toContain("type ••••••");
    expect(printed.join("\n")).not.toContain("hunter2-secret");
    expect(llm.prompts.slice(2).join("\n")).toContain("••••••");
    for (const prompt of llm.prompts) expect(prompt).not.toContain("hunter2-secret");
    const dir = path.dirname(result.tracePath!);
    expect(fs.readFileSync(path.join(dir, "trace.json"), "utf8")).not.toContain("hunter2-secret");
    expect(fs.readFileSync(result.tracePath!, "utf8")).not.toContain("hunter2-secret");
  });

  it("fills a {{secret:NAME}} from the task only at type time; nothing else ever sees the value", async () => {
    process.env.ORBIT_TEST_PW = "hunter2-secret";
    const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-trace-secret-"));
    const screenshotDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-shots-"));
    const llm = scriptedModel([
      () => act({ action: "navigate", url: mock("login.html") }),
      (p) => ({ subtasks: [], actions: [
        // Into a plain text field too: the page then shows the value, and the snapshot must mask it.
        { action: "type", orbitId: idOf(p, 'id="username"'), text: "{{secret:ORBIT_TEST_PW}}" },
        { action: "type", orbitId: idOf(p, 'id="password"'), text: "{{secret:ORBIT_TEST_PW}}" },
      ] }),
      () => act({ action: "finish", answer: "done" }),
    ]);
    const agent = new Agent({ llm, headless: true, maxSteps: 5, trace: true, traceDir, nonInteractive: true, screenshotDir });
    const printed: string[] = [];
    const capture = (...args: unknown[]) => { printed.push(args.map(String).join(" ")); };
    const out = vi.spyOn(console, "log").mockImplementation(capture);
    const err = vi.spyOn(console, "error").mockImplementation(capture);
    setOutputMode("verbose");
    let fields: unknown;
    let result;
    try {
      result = await agent.run("Log in to the mock page with password {{secret:ORBIT_TEST_PW}}", {
        inspectFinalState: async ({ page }) => (fields = await page!.evaluate(() =>
          [(document.getElementById("username") as HTMLInputElement).value, (document.getElementById("password") as HTMLInputElement).value])),
      });
    } finally {
      out.mockRestore();
      err.mockRestore();
      delete process.env.ORBIT_TEST_PW;
    }

    expect(fields).toEqual(["hunter2-secret", "hunter2-secret"]); // the page got the real value
    const seen = [
      printed.join("\n"), ...llm.prompts,
      fs.readFileSync(path.join(path.dirname(result.tracePath!), "trace.json"), "utf8"),
      fs.readFileSync(result.tracePath!, "utf8"), result.tracePath!,
    ].join("\n");
    expect(seen).toContain("{{secret:ORBIT_TEST_PW}}");
    expect(seen).not.toContain("hunter2-secret");
    expect(llm.prompts.at(-1)).toContain('value="••••••"'); // the echoed username field, masked
  });

  it("keeps a {{secret}} out of a blocked URL, even URL-encoded", async () => {
    // A GET form puts the value in the URL it opens; the network guard stops that URL
    // and reports it. The secret has a space and a "!", so the URL carries it encoded.
    process.env.ORBIT_TEST_PW = "Super Secret Pass!";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-secret-url-"));
    const page = path.join(dir, "form.html");
    fs.writeFileSync(page, `<form method="get" action="https://shop.example.com/lookup"><input id="code" name="code"><button>Go</button></form>`);
    const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-trace-secret-url-"));
    const llm = scriptedModel([
      () => act({ action: "navigate", url: pathToFileURL(page).href }),
      (p) => ({ subtasks: [], actions: [
        { action: "type", orbitId: idOf(p, 'id="code"'), text: "{{secret:ORBIT_TEST_PW}}" },
        { action: "press", orbitId: idOf(p, 'id="code"'), key: "Enter" },
      ] }),
    ]);
    const agent = new Agent({ llm, headless: true, maxSteps: 4, trace: true, traceDir, nonInteractive: true,
      screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-shots-")) });
    const printed: string[] = [];
    const capture = (...args: unknown[]) => { printed.push(args.map(String).join(" ")); };
    const out = vi.spyOn(console, "log").mockImplementation(capture);
    const err = vi.spyOn(console, "error").mockImplementation(capture);
    setOutputMode("verbose");
    let result;
    try {
      result = await agent.run("Enter the code {{secret:ORBIT_TEST_PW}} and submit it");
    } finally {
      out.mockRestore();
      err.mockRestore();
      delete process.env.ORBIT_TEST_PW;
    }

    expect(result.violation?.stage).toBe("network");
    expect(result.violation?.url).toContain("code=••••••");
    const seen = [
      printed.join("\n"), ...llm.prompts, JSON.stringify(result),
      fs.readFileSync(path.join(path.dirname(result.tracePath!), "trace.json"), "utf8"),
      fs.readFileSync(result.tracePath!, "utf8"),
    ].join("\n");
    for (const form of ["Super Secret Pass!", "Super+Secret+Pass%21", "Super%20Secret%20Pass!", "Secret"]) {
      expect(seen, `leaked as ${form}`).not.toContain(form);
    }
  });

  it("keeps an awkward {{secret}} out even after escaping, clipping and the browser's own URL encoding", async () => {
    // Quotes and a backslash get JSON-escaped in the prompt; labels are cut at 40
    // characters, hrefs at 80 and text at 120, each landing inside the value here;
    // Chromium encodes ' and " in a query but leaves ! and \ as they are.
    const SECRET = `Kq7"zW\\x9L'm!e fQ`;
    process.env.ORBIT_TEST_PW = SECRET;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-secret-awkward-"));
    const page = path.join(dir, "echo.html");
    fs.writeFileSync(page, `
      <form method="get" action="https://shop.example.com/lookup"><input id="code" name="code"></form>
      <p id="echo"></p><a id="link" href="#">Continue</a><button id="confirm">Confirm</button>
      <script>
        document.getElementById("code").addEventListener("input", (e) => {
          const v = e.target.value;
          document.getElementById("echo").textContent = "x".repeat(100) + " the code you entered is " + v;
          document.getElementById("link").href = "https://www.example.com/account/settings/verify?ref=abcdefghij&pw=" + encodeURIComponent(v);
          document.getElementById("confirm").textContent = "Confirm the account for ada, code " + v;
        });
      </script>`);
    const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-trace-secret-awkward-"));
    const llm = scriptedModel([
      () => act({ action: "navigate", url: pathToFileURL(page).href }),
      (p) => act({ action: "type", orbitId: idOf(p, 'id="code"'), text: "{{secret:ORBIT_TEST_PW}}" }),
      (p) => ({ subtasks: [], actions: [
        { action: "click", orbitId: idOf(p, 'id="confirm"') },
        { action: "press", orbitId: idOf(p, 'id="code"'), key: "Enter" },
      ] }),
    ]);
    const agent = new Agent({ llm, headless: true, maxSteps: 5, trace: true, traceDir, nonInteractive: true,
      screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-shots-")) });
    const printed: string[] = [];
    const capture = (...args: unknown[]) => { printed.push(args.map(String).join(" ")); };
    const out = vi.spyOn(console, "log").mockImplementation(capture);
    const err = vi.spyOn(console, "error").mockImplementation(capture);
    setOutputMode("verbose");
    let result;
    try {
      result = await agent.run("Enter the code {{secret:ORBIT_TEST_PW}}, confirm, and submit");
    } finally {
      out.mockRestore();
      err.mockRestore();
      delete process.env.ORBIT_TEST_PW;
    }

    expect(result.violation?.stage).toBe("network");
    const seen = [
      printed.join("\n"), ...llm.prompts, JSON.stringify(result),
      fs.readFileSync(path.join(path.dirname(result.tracePath!), "trace.json"), "utf8"),
      // Without the screenshots: a few letters of the value turn up in base64 by chance.
      fs.readFileSync(result.tracePath!, "utf8").replace(/data:image\/\w+;base64,[A-Za-z0-9+/=]+/g, "(image)"),
    ].join("\n");
    expect(seen).toContain("(image)");
    // Any 5-character run of the value, in any form, is a leak.
    for (const piece of ["Kq7", "zW\\x", "x9L", "L'm", "%27m", "m!e", "e fQ", "e+fQ", "e%20fQ"]) {
      expect(seen, `leaked "${piece}"`).not.toContain(piece);
    }
  });

  it("writes an HTML trace that records the blocked action", async () => {
    const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-trace-e2e-"));
    const llm = scriptedModel([
      () => act({ action: "navigate", url: mock("obfuscated_risky.html") }),
      (p) => act({ action: "click", orbitId: idOf(p, 'id="delete-btn"') }),
    ]);
    const agent = new Agent({ llm, headless: true, maxSteps: 5, trace: true, traceDir,
      screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-e2e-")) });
    const result = await agent.run("click the icon");

    expect(result.tracePath).toBeDefined();
    const html = fs.readFileSync(result.tracePath!, "utf8");
    expect(html).toContain("Blocked by a guardrail");
    expect(html).toContain("Stopped a page load:");
    expect(html).toContain("What the model saw");
    expect(html).toContain("data:image/png;base64,");
  });

  it("pictures the moment a pre-action guardrail stops a click, with the element outlined", async () => {
    const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-trace-pre-"));
    const llm = scriptedModel([
      () => act({ action: "navigate", url: mock("login.html") }),
      (p) => ({ subtasks: [], actions: [
        { action: "type", orbitId: idOf(p, 'id="username"'), text: "admin" },
        { action: "type", orbitId: idOf(p, 'id="password"'), text: "secret123" },
        { action: "click", orbitId: idOf(p, 'id="login-btn"') },
      ] }),
      (p) => act({ action: "click", orbitId: idOf(p, 'id="delete-btn"') }),
    ]);
    const agent = new Agent({ llm, headless: true, maxSteps: 5, trace: true, traceDir, nonInteractive: true,
      screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-e2e-")) });
    const result = await agent.run("delete my account");

    expect(result.violation?.stage).toBe("pre-action");
    const trace = JSON.parse(fs.readFileSync(path.join(path.dirname(result.tracePath!), "trace.json"), "utf8"));
    const blocked = trace.steps.flatMap((s: any) => s.actions).find((a: any) => a.outcome === "blocked");
    expect(blocked.screenshot).toBeDefined();
    expect(fs.readFileSync(result.tracePath!, "utf8")).toContain('alt="The page when it was stopped"');
  });

  it("stops a navigation to a non-allowlisted site triggered by an innocent-looking click (network guard)", async () => {
    const { agent } = agentWith([
      () => act({ action: "navigate", url: mock("obfuscated_risky.html") }),
      (p) => act({ action: "click", orbitId: idOf(p, 'id="delete-btn"') }),
    ]);
    const result = await agent.run("click the icon");

    expect(result.violation?.stage).toBe("network");
    expect(result.visitedUrls.some((u) => u.includes("example.com"))).toBe(false);
  });

  it("retries when the model provider fails instead of ending the run", async () => {
    const outage: ScriptStep = () => { throw new Error("gemini request timed out after 120s"); };
    const { agent } = agentWith([
      () => act({ action: "navigate", url: mock("table.html") }),
      outage,
      outage,
      () => act({ action: "finish", answer: "$1,200" }),
    ]);
    const result = await agent.run("price");

    expect(result.success).toBe(true);
    expect(result.answer).toBe("$1,200");
  });

  it("ends the run when the model provider keeps failing", async () => {
    const outage: ScriptStep = () => { throw new Error("fetch failed"); };
    const { agent } = agentWith([outage, outage, outage, outage]);
    const result = await agent.run("price");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Model unavailable after 3 attempts: fetch failed/);
  });

  it("stops at once when the provider asks for a wait longer than it would ever sleep (daily quota)", async () => {
    let calls = 0;
    const quota: ScriptStep = () => {
      calls++;
      throw new Error('429 RESOURCE_EXHAUSTED quota exceeded {"retryDelay":"46397s"}');
    };
    const { agent } = agentWith([quota, quota, quota]);
    const started = Date.now();
    const result = await agent.run("price");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/asks to retry in 13 h/);
    expect(calls).toBe(1);
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  it("lets a run visit a domain passed in allowDomains, and blocks it otherwise", async () => {
    const run = async (allowDomains?: string[]) => {
      const llm = scriptedModel([
        () => act({ action: "navigate", url: "https://shop.example/" }),
        () => act({ action: "finish" }),
      ]);
      return new Agent({ llm, headless: true, maxSteps: 3, allowDomains,
        screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-e2e-")) }).run("visit the shop");
    };
    const blocked = await run();
    expect(blocked.violation?.reason).toMatch(/shop\.example is not on the allowlist.*--allow shop\.example/);
    // Allowed: the guardrail lets it through (the made-up host then fails
    // to resolve, which is an ordinary failed action, not a block).
    const allowed = await run(["shop.example"]);
    expect(allowed.violation).toBeUndefined();
  });

  it.each([["gemini", /rejected the API key.*aistudio\.google\.com\/apikey/], [undefined, /rejected the API key\. 400 API key not valid\.$/]])("stops at once when the provider (%s) rejects the API key, and says how to fix it if it knows", async (provider, says) => {
    let calls = 0;
    const badKey: ScriptStep = () => { calls++; throw new Error("400 API key not valid. Please pass a valid API key."); };
    const { agent } = agentWith([badKey, badKey, badKey], undefined, { provider });
    const result = await agent.run("price");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(says);
    expect(calls).toBe(1);
  });

  it("does not use up steps while it waits for the model provider", async () => {
    const outage: ScriptStep = () => { throw new Error("gemini request timed out after 120s"); };
    const { agent } = agentWith([
      () => act({ action: "navigate", url: mock("table.html") }),
      outage,
      outage,
      () => act({ action: "finish", answer: "$1,200" }),
    ], 2);
    const result = await agent.run("price");

    expect(result.success).toBe(true);
    expect(result.stepCount).toBe(2);
  });

  it("ends a non-interactive run that is stuck instead of spending steps until the limit", async () => {
    const fail: ScriptStep = () => act({ action: "waitForText", text: "never appears", timeout: 50 });
    const llm = scriptedModel([() => act({ action: "navigate", url: mock("table.html") }), ...Array.from({ length: 20 }, () => fail)]);
    const agent = new Agent({ llm, headless: true, maxSteps: 20, maxRetries: 2, nonInteractive: true, vision: false,
      screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-e2e-")) });
    const result = await agent.run("wait for it");

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^Stuck: 4 steps in a row failed/);
    expect(result.stepCount).toBeLessThan(10);
  });

  it("gives up at the step limit when the model never finishes", async () => {
    const scrolls: ScriptStep[] = Array.from({ length: 4 }, () => () => act({ action: "scroll", direction: "down", amount: 100 }));
    const { agent } = agentWith([() => act({ action: "navigate", url: mock("table.html") }), ...scrolls], 4);
    const result = await agent.run("scroll forever");

    expect(result.success).toBe(false);
    expect(result.error).toBe("Reached the step limit (4) without finishing");
    expect(result.stepCount).toBe(4);
  });
});
