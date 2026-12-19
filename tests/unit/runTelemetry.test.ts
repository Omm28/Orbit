import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpanStatusCode, context, trace } from "@opentelemetry/api";
import { RunTelemetry } from "../../src/telemetry/RunTelemetry";
import { LLMClient, LLMReply } from "../../src/llm/LLMClient";
import { PageSnapshot } from "../../src/types";
import { logger } from "../../src/utils/logger";
import { Secrets } from "../../src/agent/secrets";
import { SpanRecorder, everything, idOfSpan, kindOf, parentOf, recordSpans } from "../support/memorySpans";

const INFO = { runId: "run-1", model: "gemini / gemini-test", provider: "gemini", maxSteps: 5 };
const PAGE: PageSnapshot = {
  url: "https://shop.test/login", title: "Log in",
  elements: [
    { orbitId: 1, tag: "input", type: "text", enabled: true },
    { orbitId: 2, tag: "input", type: "password", enabled: true },
    { orbitId: 3, tag: "button", text: "Delete account", enabled: true },
  ],
};
const noMask = (text: string) => text;
const client = (reply: Partial<LLMReply> | Error): LLMClient => ({
  chat: async () => {
    if (reply instanceof Error) throw reply;
    return { text: "{}", ...reply };
  },
});
const ask = (llm: LLMClient, content = "the prompt") =>
  llm.chat([{ role: "system", content: "rules" }, { role: "user", content }]);

describe("RunTelemetry with no OpenTelemetry SDK registered", () => {
  it("records nothing, has no trace id, and every call is safe", async () => {
    const t = new RunTelemetry("task", noMask, INFO);
    expect(t.traceId).toBeUndefined();
    t.startStep(1);
    t.stepPage(PAGE);
    await ask(t.tracingClient(client({ text: "ok" }), { provider: "gemini", model: "m" }));
    const action = t.startAction({ action: "click", orbitId: 3 }, 'click [3] "Delete account"', PAGE);
    action.guardrail("pre-action", "risky", "Allow?")(false, "user");
    action.end("blocked", { error: "risky" });
    t.note("a note");
    t.endRun({ success: false, steps: 1, error: "x" });
  });
});

describe("RunTelemetry", () => {
  let rec: SpanRecorder;
  beforeEach(() => { rec = recordSpans(); });
  afterEach(async () => { delete process.env.ORBIT_OTEL_CONTENT; await rec.stop(); });

  it("builds one trace: run → step → model call and action → guardrail, each with its OpenInference kind", async () => {
    const t = new RunTelemetry("Delete my account", noMask, INFO);
    t.startStep(1);
    t.stepPage(PAGE, "Open settings");
    await ask(t.tracingClient(client({ text: '{"actions":[]}' }), { provider: "gemini", model: "gemini-test" }));
    t.stepDecision("The delete button is here.", [{ title: "Open settings", status: "in_progress" }]);
    const action = t.startAction({ action: "click", orbitId: 3 }, 'click [3] "Delete account"', PAGE);
    const decide = action.guardrail("pre-action", '"Delete account" matches a risky keyword', 'Allow clicking "Delete account" once?');
    decide(false, "non-interactive");
    action.end("blocked", { error: '"Delete account" matches a risky keyword' });
    t.endRun({ success: false, steps: 1, error: "Safety violation", violation: { stage: "pre-action", reason: "risky keyword" } });

    const run = rec.one("orbit.run"), step = rec.one("step 1"), chat = rec.one("chat gemini-test");
    const click = rec.one("click"), guard = rec.one("guardrail pre-action");
    expect(new Set(rec.spans().map((s) => s.spanContext().traceId))).toEqual(new Set([t.traceId]));
    expect(parentOf(run)).toBeUndefined();
    expect(parentOf(step)).toBe(idOfSpan(run));
    expect(parentOf(chat)).toBe(idOfSpan(step));
    expect(parentOf(click)).toBe(idOfSpan(step));
    expect(parentOf(guard)).toBe(idOfSpan(click));
    expect([run, step, chat, click, guard].map(kindOf)).toEqual(["AGENT", "CHAIN", "LLM", "TOOL", "GUARDRAIL"]);

    expect(run.attributes).toMatchObject({ "input.value": "Delete my account", "orbit.outcome": "blocked", "orbit.success": false, "orbit.violation.stage": "pre-action" });
    expect(run.status).toEqual({ code: SpanStatusCode.ERROR, message: "Stopped by a guardrail (pre-action): risky keyword" });
    expect(step.attributes).toMatchObject({ "orbit.page.url": PAGE.url, "orbit.subtask": "Open settings", "output.value": "The delete button is here.", "orbit.step.outcome": "failed" });
    expect(click.attributes).toMatchObject({ "tool.name": "click", "input.value": 'click [3] "Delete account"', "orbit.action.outcome": "blocked" });
    expect(click.status.code).toBe(SpanStatusCode.ERROR);
    // The guardrail did its job: its own span is not an error.
    expect(guard.attributes).toMatchObject({ "orbit.guardrail.decision": "refused", "orbit.guardrail.decided_by": "non-interactive", "orbit.guardrail.question": 'Allow clicking "Delete account" once?' });
    expect(guard.status.code).toBe(SpanStatusCode.OK);
  });

  it("records the messages, the reply, tokens and cost of a model call, as the model that replied", async () => {
    const t = new RunTelemetry("task", noMask, INFO);
    t.startStep(1);
    // A backup model answered: the span says so, not the configured one.
    const llm = t.tracingClient(client({ text: '{"a":1}', provider: "ollama", model: "llama3.1:8b",
      usage: { inputTokens: 1000, outputTokens: 200 }, price: { input: 0.25, output: 1.5 } }), { provider: "gemini", model: "gemini-test" });
    await ask(llm, "page and task");
    t.endRun({ success: true, steps: 1 });

    const chat = rec.one("chat gemini-test");
    expect(chat.attributes).toMatchObject({
      "llm.input_messages.0.message.role": "system", "llm.input_messages.0.message.content": "rules",
      "llm.input_messages.1.message.role": "user",   "llm.input_messages.1.message.content": "page and task",
      "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": '{"a":1}',
      "llm.provider": "ollama", "llm.model_name": "llama3.1:8b", "gen_ai.request.model": "gemini-test", "gen_ai.response.model": "llama3.1:8b",
      "llm.token_count.prompt": 1000, "llm.token_count.completion": 200, "llm.token_count.total": 1200,
    });
    expect(chat.attributes["llm.cost.prompt"]).toBeCloseTo(0.00025);
    expect(chat.attributes["llm.cost.completion"]).toBeCloseTo(0.0003);
    expect(chat.attributes["llm.cost.total"]).toBeCloseTo(0.00055);
  });

  it("marks a failed model call as an error and passes the error on unchanged", async () => {
    const t = new RunTelemetry("task", noMask, INFO);
    t.startStep(1);
    const boom = new Error("429 quota exceeded");
    await expect(ask(t.tracingClient(client(boom), { provider: "gemini", model: "m" }))).rejects.toBe(boom);
    t.note("Model request failed: 429 quota exceeded");
    t.endRun({ success: false, steps: 1, error: "Model unavailable" });

    const chat = rec.one("chat m");
    expect(chat.status).toEqual({ code: SpanStatusCode.ERROR, message: "429 quota exceeded" });
    expect(chat.events.map((e) => [e.name, e.attributes?.["exception.message"]])).toEqual([["exception", "429 quota exceeded"]]);
    expect(rec.one("step 1").events.map((e) => e.attributes?.message)).toEqual(["Model request failed: 429 quota exceeded"]);
  });

  it("leaves prompts and replies out with ORBIT_OTEL_CONTENT=false, but keeps the counts", async () => {
    process.env.ORBIT_OTEL_CONTENT = "false";
    const t = new RunTelemetry("task", noMask, INFO);
    t.startStep(1);
    await ask(t.tracingClient(client({ text: "the reply", usage: { inputTokens: 10, outputTokens: 2 } }), { provider: "gemini", model: "m" }), "the prompt");
    t.endRun({ success: true, steps: 1 });

    const chat = rec.one("chat m");
    expect(Object.keys(chat.attributes).filter((k) => k.includes("message") || k === "input.value" || k === "output.value")).toEqual([]);
    expect(everything([chat])).not.toContain("the prompt");
    expect(everything([chat])).not.toContain("the reply");
    expect(chat.attributes["llm.token_count.total"]).toBe(12);
  });

  it("with ORBIT_OTEL_CONTENT=false a typed password is still dots where the model repeats it", async () => {
    process.env.ORBIT_OTEL_CONTENT = "false";
    const password = "Hunter2-pass!";
    const t = new RunTelemetry("Log in", noMask, INFO);
    t.startStep(1);
    t.stepPage(PAGE);
    await ask(t.tracingClient(client({ text: JSON.stringify({ actions: [{ action: "type", orbitId: 2, text: password }] }) }), { provider: "gemini", model: "m" }));
    t.stepDecision(`I will type ${password}`, []);
    t.note(`retrying with ${password}`);
    t.endStep("ok");
    t.endRun({ success: true, steps: 1, answer: `Logged in with ${password}` });

    const all = JSON.stringify(rec.spans().map((s) => [s.attributes, s.events, s.status]));
    expect(all).not.toContain("Hunter2");
    expect(rec.one("orbit.run").attributes["output.value"]).toBe("Logged in with ••••••");
  });

  it("a bad ORBIT_OTEL_CONTENT doesn't fail the run: it warns and leaves prompts out", async () => {
    process.env.ORBIT_OTEL_CONTENT = "nope";
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const t = new RunTelemetry("task", noMask, INFO);
    t.startStep(1);
    await ask(t.tracingClient(client({ text: "the reply" }), { provider: "gemini", model: "m" }), "the prompt");
    t.endRun({ success: true, steps: 1 });
    expect(warn).toHaveBeenCalledWith('ORBIT_OTEL_CONTENT must be true or false, got "nope". Prompts and replies are left out of the trace.');
    expect(everything([rec.one("chat m")])).not.toContain("the prompt");
    warn.mockRestore();
  });

  it("masks every string it records with the run's masking", async () => {
    const SECRET = "s3cr3t-value";
    const mask = (text: string) => text.split(SECRET).join("••••••");
    const t = new RunTelemetry(`Log in with ${SECRET}`, mask, INFO);
    t.startStep(1);
    t.stepPage({ ...PAGE, url: `https://shop.test/?code=${SECRET}`, title: SECRET }, SECRET);
    await ask(t.tracingClient(client({ text: SECRET, model: SECRET }), { provider: "gemini", model: "m" }), `prompt ${SECRET}`);
    await ask(t.tracingClient(client(new Error(`failed with ${SECRET}`)), { provider: "gemini", model: "m" })).catch(() => {});
    t.stepDecision(SECRET, [{ title: SECRET, status: "todo" }]);
    t.note(`note ${SECRET}`);
    const action = t.startAction({ action: "navigate", url: `https://x.test/${SECRET}` }, `open ${SECRET}`, PAGE);
    action.guardrail("network", SECRET, SECRET, SECRET)(false, "user");
    action.end("blocked", { error: SECRET, url: SECRET });
    t.endRun({ success: false, steps: 1, error: SECRET, answer: SECRET, data: { k: SECRET }, violation: { stage: "network", reason: SECRET } });

    const all = everything(rec.spans());
    expect(all).not.toContain(SECRET);
    expect(all).toContain("••••••");
  });

  it("hides what the model typed into a password field, in its reply and in a repair round's copy", async () => {
    const t = new RunTelemetry("task", noMask, INFO);
    t.startStep(1);
    t.stepPage(PAGE);
    // Quotes and a backslash: in the raw JSON reply the text is escaped.
    const password = 'hu"nter\\2-pw';
    const reply = JSON.stringify({ actions: [
      { action: "type", orbitId: 2, text: password },
      { action: "type", orbitId: 1, text: "alice" },
    ] });
    await ask(t.tracingClient(client({ text: reply }), { provider: "gemini", model: "m" }));
    // The model's reason and plan for the step may repeat it.
    t.stepDecision(`Typing ${password} into the password field`, [{ title: `Log in with ${password}`, status: "in_progress" }]);
    // ...and so may a later step's.
    t.startStep(2);
    t.stepPage(PAGE);
    t.stepDecision(`Logged in with ${password}, now opening settings`, []);
    // ...and its final answer, a note, or an action's error.
    t.note(`Retrying the login with ${password}`);
    const finish = t.startAction({ action: "finish", answer: `Your password ${password} works` }, "finish", PAGE);
    finish.end("finish", { answer: `Your password ${password} works` });
    // A repair round sends the bad reply back as an assistant message, here with text around it.
    const llm = t.tracingClient(client({ text: "{}" }), { provider: "gemini", model: "m" });
    await llm.chat([{ role: "user", content: "p" }, { role: "assistant", content: `Sure: ${reply} done` }, { role: "user", content: "fix it" }]);
    t.endRun({ success: true, steps: 1, answer: `Your password ${password} works` });

    const all = everything(rec.spans());
    expect(all).not.toContain("nter");
    expect(rec.one("orbit.run").attributes["output.value"]).toBe("Your password •••••• works");
    expect(all).toContain("alice"); // an ordinary field is left as typed
    expect(rec.spans().filter((s) => s.name === "chat m")[0].attributes["llm.output_messages.0.message.content"])
      .toBe(reply.replace(JSON.stringify(password).slice(1, -1), "••••••"));
  });

  it("a one-letter password is dots in free text, but leaves Orbit's fixed values whole", async () => {
    const info = { ...INFO, runId: "2026-12-20T00-00-00_log_in_as_alice", model: "gemini / gemini-3.1-flash-lite" };
    const t = new RunTelemetry("Log in", noMask, info);
    t.startStep(1);
    t.stepPage(PAGE);
    const reply = JSON.stringify({ actions: [{ action: "type", orbitId: 2, text: "a" }] });
    await ask(t.tracingClient(client({ text: reply, model: "gemini-3.1-flash-lite" }), { provider: "gemini", model: "gemini-3.1-flash-lite" }), "the page");
    t.endRun({ success: true, steps: 1, answer: "Logged in as alice" });

    const chat = rec.one("chat gemini-3.1-flash-lite");
    expect(chat.attributes).toMatchObject({
      "llm.model_name": "gemini-3.1-flash-lite", "gen_ai.operation.name": "chat",
      "output.mime_type": "application/json", "input.mime_type": "text/plain",
      "llm.output_messages.0.message.role": "assistant",
    });
    const run = rec.one("orbit.run");
    expect(run.attributes).toMatchObject({ "orbit.run_id": info.runId, "orbit.model": info.model, "orbit.outcome": "success", "output.mime_type": "text/plain" });
    // Free text: over-hidden, the safe way.
    expect(run.attributes["output.value"]).toBe("Logged in ••••••s ••••••lice");
  });

  it("a typed password that is part of a secret does not stop the secret being masked", async () => {
    vi.stubEnv("AUDIT_TOKEN", "tok-abcdef-123456");
    const secrets = Secrets.fromTask("Log in with {{secret:AUDIT_TOKEN}}");
    const t = new RunTelemetry("Log in", (text) => secrets.mask(text), INFO);
    t.startStep(1);
    t.stepPage(PAGE);
    await ask(t.tracingClient(client({ text: JSON.stringify({ actions: [{ action: "type", orbitId: 2, text: "a" }] }) }), { provider: "gemini", model: "m" }));
    t.note("Request with tok-abcdef-123456 was refused");
    t.endRun({ success: false, steps: 1, error: "Typing failed: tok-abcdef-123456 rejected" });

    const all = JSON.stringify(rec.spans().map((s) => [s.attributes, s.events, s.status]));
    for (const piece of ["bcdef", "123456", "tok-"]) expect(all).not.toContain(piece);
    expect(rec.one("orbit.run").attributes["orbit.error"]).toBe("Typing f••••••iled: •••••• rejected");
    vi.unstubAllEnvs();
  });

  it("files the run under the caller's active span, so an eval or a request can hold it", () => {
    const parent = trace.getTracer("caller").startSpan("eval signup");
    context.with(trace.setSpan(context.active(), parent), () => new RunTelemetry("task", noMask, INFO).endRun({ success: true, steps: 0 }));
    parent.end();
    expect(parentOf(rec.one("orbit.run"))).toBe(idOfSpan(parent as never));
  });

  it("ends the run and an open step once, even when the run ends unexpectedly", () => {
    const t = new RunTelemetry("task", noMask, INFO);
    t.startStep(1);
    const action = t.startAction({ action: "scroll", direction: "down", amount: 100 }, "scroll down", PAGE);
    action.end("ok");
    action.end("failed", { error: "second call" });
    t.endRun();
    t.endRun({ success: true, steps: 1 });

    expect(rec.one("scroll").attributes["orbit.action.outcome"]).toBe("ok");
    expect(rec.one("step 1").status).toEqual({ code: SpanStatusCode.ERROR, message: "The run ended unexpectedly" });
    expect(rec.one("orbit.run").status).toEqual({ code: SpanStatusCode.ERROR, message: "The run ended unexpectedly" });
  });
});
