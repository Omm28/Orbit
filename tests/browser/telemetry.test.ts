// The OpenTelemetry trace of whole runs: the real agent loop in headless
// Chromium with a scripted model, and an in-memory exporter in place of Phoenix.

import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SpanStatusCode } from "@opentelemetry/api";
import { Agent, AgentOptions } from "../../src/agent/Agent";
import { act, idOf, scriptedModel, ScriptStep } from "../support/scriptedModel";
import { SpanRecorder, everything, idOfSpan, kindOf, parentOf, recordSpans } from "../support/memorySpans";

// The terminal's yes/no question, answered by the test: stdin here is the test runner's.
const terminal = vi.hoisted(() => ({ answer: { yes: false, answered: true } }));
vi.mock("../../src/utils/hitl", async (original) => ({
  ...(await original<typeof import("../../src/utils/hitl")>()),
  ask: async () => terminal.answer,
}));

let pageUrl: string;
let formUrl: string;
beforeAll(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-otel-pages-"));
  fs.writeFileSync(path.join(dir, "account.html"), `<title>Account</title>
    <input id="username" placeholder="Username"><input id="password" type="password" placeholder="Password">
    <button id="delete" onclick="document.title='Deleted'">Delete account</button>`);
  // A GET form: the typed value goes into the URL it opens, which the network guard stops.
  fs.writeFileSync(path.join(dir, "form.html"), `<form method="get" action="https://shop.example.com/checkout"><input id="code" name="code"><button>Go</button></form>`);
  pageUrl = pathToFileURL(path.join(dir, "account.html")).href;
  formUrl = pathToFileURL(path.join(dir, "form.html")).href;
  const policyFile = path.join(dir, "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify({ allowFileUrls: true }));
  process.env.ORBIT_POLICY = policyFile;
});

let rec: SpanRecorder;
beforeEach(() => { rec = recordSpans(); });
afterEach(async () => { await rec.stop(); delete process.env.ORBIT_TEST_PW; });

function agentWith(steps: ScriptStep[], extra: Partial<AgentOptions> = {}) {
  return new Agent({
    llm: Object.assign(scriptedModel(steps), { name: "scripted" }), headless: true, maxSteps: 6, maxRetries: 2,
    providerRetryDelayMs: 1, recordVideo: false, nonInteractive: true,
    screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-otel-shots-")), ...extra,
  });
}

const named = (prefix: string) => rec.spans().filter((s) => s.name.startsWith(prefix));

describe("a run's OpenTelemetry trace", () => {
  it("is one tree, run → steps → model calls and actions → the guardrail that stopped it, with the run's result", async () => {
    const agent = agentWith([
      () => act({ action: "navigate", url: pageUrl }, [{ title: "Open the account page", status: "in_progress" }]),
      (p) => ({ thought: "Filling in the login.", subtasks: [], actions: [
        { action: "type", orbitId: idOf(p, 'id="username"'), text: "alice" },
        { action: "type", orbitId: idOf(p, 'id="password"'), text: "hunter2-secret" },
      ] }),
      (p) => act({ action: "click", orbitId: idOf(p, 'id="delete"') }),
    ]);
    const result = await agent.run(`Delete the account at ${pageUrl}`);
    expect(result.violation?.stage).toBe("pre-action");

    const run = rec.one("orbit.run");
    expect(result.traceId).toBe(run.spanContext().traceId);
    expect(new Set(rec.spans().map((s) => s.spanContext().traceId)).size).toBe(1);
    expect(kindOf(run)).toBe("AGENT");
    expect(run.attributes).toMatchObject({ "orbit.outcome": "blocked", "orbit.steps": 3, "orbit.model": "scripted", "orbit.violation.stage": "pre-action" });
    // No answer, so no output and no output type.
    expect(run.attributes["output.value"]).toBeUndefined();
    expect(run.attributes["output.mime_type"]).toBeUndefined();
    expect(run.status.code).toBe(SpanStatusCode.ERROR);

    const steps = named("step ");
    expect(steps.map((s) => s.name).sort()).toEqual(["step 1", "step 2", "step 3"]);
    for (const step of steps) {
      expect(parentOf(step)).toBe(idOfSpan(run));
      expect(kindOf(step)).toBe("CHAIN");
      // One model call per step, under it.
      expect(named("chat ").filter((c) => parentOf(c) === idOfSpan(step))).toHaveLength(1);
    }
    expect(rec.one("step 2").attributes).toMatchObject({ "orbit.page.title": "Account", "output.value": "Filling in the login.", "orbit.step.outcome": "ok" });
    expect(rec.one("step 3").attributes["orbit.step.outcome"]).toBe("failed");

    // The actions, in words, under their step.
    const types = rec.spans().filter((s) => s.name === "type");
    expect(types.map((s) => s.attributes["input.value"])).toEqual(['type "alice" into [1] "Username"', 'type •••••• into [2] "Password"']);
    expect(types.every((s) => parentOf(s) === idOfSpan(rec.one("step 2")))).toBe(true);
    const click = rec.one("click");
    expect(click.attributes).toMatchObject({ "orbit.action.outcome": "blocked", "tool.name": "click" });
    const guard = rec.one("guardrail pre-action");
    expect(parentOf(guard)).toBe(idOfSpan(click));
    expect(guard.attributes).toMatchObject({ "orbit.guardrail.decision": "refused", "orbit.guardrail.decided_by": "non-interactive" });

    // A password typed in plain text, not as a {{secret}}, is still dots: in the actions and in the model's reply.
    expect(everything(rec.spans())).not.toContain("hunter2-secret");
    expect(everything(rec.spans())).toContain("••••••");
  });

  it("records who approved a guardrail, and a finished run's answer", async () => {
    const asked: string[] = [];
    const agent = agentWith([
      () => act({ action: "navigate", url: pageUrl }),
      (p) => act({ action: "click", orbitId: idOf(p, 'id="delete"') }),
      () => act({ action: "finish", answer: "Account deleted" }),
    ], { nonInteractive: false, approve: async (question) => { asked.push(question); return true; } });
    const result = await agent.run(`Delete the account at ${pageUrl}`);
    expect(result.success).toBe(true);
    expect(asked).toEqual(['Allow clicking "Delete account" once?']);

    expect(rec.one("guardrail pre-action").attributes).toMatchObject({
      "orbit.guardrail.decision": "approved", "orbit.guardrail.decided_by": "approve-callback",
      "orbit.guardrail.question": 'Allow clicking "Delete account" once?',
    });
    expect(rec.one("click").attributes["orbit.action.outcome"]).toBe("approved");
    expect(rec.one("click").status.code).toBe(SpanStatusCode.OK);
    expect(rec.one("finish").attributes["output.value"]).toBe("Account deleted");
    expect(rec.one("orbit.run").attributes).toMatchObject({ "orbit.outcome": "success", "output.value": "Account deleted" });
    expect(rec.one("orbit.run").status.code).toBe(SpanStatusCode.OK);
  });

  it.each([
    ["someone answered no at the terminal", { yes: false, answered: true }, "refused", "user"],
    ["someone answered yes at the terminal", { yes: true, answered: true }, "approved", "user"],
    ["stdin ended before anyone answered", { yes: false, answered: false }, "refused", "non-interactive"],
  ])("records who decided when %s", async (_, answer, decision, decidedBy) => {
    terminal.answer = answer;
    const agent = agentWith([
      () => act({ action: "navigate", url: pageUrl }),
      (p) => act({ action: "click", orbitId: idOf(p, 'id="delete"') }),
      () => act({ action: "finish", answer: "done" }),
    ], { nonInteractive: false });
    await agent.run(`Delete the account at ${pageUrl}`);
    expect(rec.one("guardrail pre-action").attributes).toMatchObject({
      "orbit.guardrail.decision": decision, "orbit.guardrail.decided_by": decidedBy,
    });
  });

  it("records an approve function that crashed as an error, not as a refusal", async () => {
    const agent = agentWith([
      () => act({ action: "navigate", url: pageUrl }),
      (p) => act({ action: "click", orbitId: idOf(p, 'id="delete"') }),
    ], { nonInteractive: false, approve: async () => { throw new Error("microphone unplugged"); } });
    const result = await agent.run(`Delete the account at ${pageUrl}`);
    expect(result.success).toBe(false);

    const guardrail = rec.one("guardrail pre-action");
    expect(guardrail.attributes).toMatchObject({
      "orbit.guardrail.decision": "error", "orbit.guardrail.decided_by": "approve-callback",
      "orbit.guardrail.error": "microphone unplugged",
    });
    expect(guardrail.status).toEqual({ code: SpanStatusCode.ERROR, message: "microphone unplugged" });
    expect(rec.one("orbit.run").status.code).toBe(SpanStatusCode.ERROR);
  });

  it("keeps a {{secret}} out of every span: typed, echoed by the page, and URL-encoded in a blocked navigation", async () => {
    process.env.ORBIT_TEST_PW = "Super Secret Pass!";
    const agent = agentWith([
      () => act({ action: "navigate", url: pageUrl }),
      // Into a plain field too, so the page shows it and the next prompt holds it (masked).
      (p) => act({ action: "type", orbitId: idOf(p, 'id="username"'), text: "{{secret:ORBIT_TEST_PW}}" }),
      () => act({ action: "navigate", url: formUrl }),
      (p) => ({ subtasks: [], actions: [
        { action: "type", orbitId: idOf(p, 'id="code"'), text: "{{secret:ORBIT_TEST_PW}}" },
        { action: "press", orbitId: idOf(p, 'id="code"'), key: "Enter" },
      ] }),
    ]);
    const result = await agent.run("Enter the code {{secret:ORBIT_TEST_PW}} on both pages");
    expect(result.violation?.stage).toBe("network");
    expect(rec.one("guardrail network").attributes["orbit.guardrail.url"]).toContain("code=••••••");

    const all = everything(rec.spans());
    expect(all).toContain("{{secret:ORBIT_TEST_PW}}");
    for (const form of ["Super Secret Pass!", "Super+Secret+Pass%21", "Super%20Secret%20Pass!", "Secret Pass"]) {
      expect(all, `leaked as ${form}`).not.toContain(form);
    }
  });

  it("still ends with an error span when the run fails before the browser opens", async () => {
    const result = await agentWith([]).run("Log in with {{secret:ORBIT_TEST_PW}}");
    expect(result.success).toBe(false);
    const run = rec.one("orbit.run");
    expect(rec.spans()).toHaveLength(1);
    expect(run.status).toEqual({ code: SpanStatusCode.ERROR, message: expect.stringContaining("ORBIT_TEST_PW is not set") });
    expect(run.attributes["orbit.outcome"]).toBe("failed");
  });
});
