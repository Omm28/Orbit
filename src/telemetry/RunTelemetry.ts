// ──────────────────────────────────────────────────
//  Orbit – OpenTelemetry spans for one run
//
//  One trace per run:
//    run (AGENT)
//    └─ step N (CHAIN)
//       ├─ chat <model> (LLM)        every model request, repairs included
//       └─ <action> (TOOL)           click, type, navigate, finish…
//          └─ guardrail <stage> (GUARDRAIL)   only when one stopped it
//
//  Attribute names follow OpenInference, which is what Arize Phoenix reads,
//  with the OpenTelemetry GenAI names alongside for other backends.
//
//  Only @opentelemetry/api is used here. With no SDK registered every span
//  is a no-op that costs next to nothing; an app that registers its own SDK
//  gets Orbit's spans in its own traces. Parents are passed explicitly, so
//  the tree holds even without a context manager.
//
//  Nothing leaves this file unmasked: every string goes through the run's
//  secret masking, and text the model typed into a password field is dots
//  wherever it appears in free text: its raw reply, reasons, plan, notes,
//  answer and errors.
// ──────────────────────────────────────────────────

import { Attributes, AttributeValue, Context, Span, SpanStatusCode, context, trace } from "@opentelemetry/api";
import { OpenInferenceSpanKind, SemanticConventions as SC } from "@arizeai/openinference-semantic-conventions";
import { LLMClient, LLMReply } from "../llm/LLMClient";
import { AgentAction, ChatMessage, PageSnapshot, Subtask } from "../types";
import { redact } from "../agent/describe";
import { envFlag } from "../utils/env";
import { logger } from "../utils/logger";

const TRACER = "orbit";
const VERSION: string = require("../../package.json").version;
const DOTS = "••••••";

/** OpenInference's provider names for Orbit's. */
const PROVIDER: Record<string, string> = { gemini: "google", openai: "openai", ollama: "ollama" };

export type StepOutcome = "ok" | "failed" | "finished" | "recovered";
export type ActionOutcome = "ok" | "approved" | "failed" | "blocked" | "finish";
/** Who answered a guardrail's question, or why nobody was asked. */
export type Decider = "user" | "approve-callback" | "non-interactive" | "approval-limit" | "policy";

export interface RunInfo {
  runId:    string;
  /** As shown in the run header: "gemini / gemini-3.1-flash-lite". */
  model:    string;
  provider: string;
  maxSteps: number;
}

export interface RunEnd {
  success:     boolean;
  steps:       number;
  answer?:     string;
  data?:       unknown;
  error?:      string;
  violation?:  { stage: string; reason: string };
  tokens?:     { prompt: number; completion: number; estimated: boolean };
  costUsd?:    number;
}

/**
 * ORBIT_OTEL_CONTENT. startTelemetry() rejects a bad value up front; an app
 * with its own SDK gets a warning, and prompts are left out, rather than a
 * run that fails over a tracing setting.
 */
function contentSetting(): boolean {
  try {
    return envFlag("ORBIT_OTEL_CONTENT", true);
  } catch (err) {
    logger.warn(`${err instanceof Error ? err.message : String(err)} Prompts and replies are left out of the trace.`);
    return false;
  }
}

/** Attributes whose values come from Orbit's own fixed lists, never from the page or the model's text. */
const FIXED_KEYS = new Set<string>([
  SC.OPENINFERENCE_SPAN_KIND, SC.INPUT_MIME_TYPE, SC.OUTPUT_MIME_TYPE, SC.LLM_MODEL_NAME, SC.LLM_PROVIDER, SC.AGENT_NAME, SC.TOOL_NAME,
  "orbit.run_id", "orbit.model", "orbit.provider", "orbit.outcome", "orbit.step.outcome", "orbit.action.outcome",
  "orbit.guardrail.stage", "orbit.guardrail.decision", "orbit.guardrail.decided_by",
]);
const isFixed = (key: string) => FIXED_KEYS.has(key) || key.startsWith("gen_ai.") || /^llm\.(input|output)_messages\.\d+\.message\.role$/.test(key);

export class RunTelemetry {
  private readonly runSpan: Span;
  private readonly runContext: Context;
  /** The trace id, when an SDK is recording; undefined otherwise. Read at the start: an ended span no longer says it records. */
  readonly traceId?: string;
  private step?: { span: Span; context: Context; number: number };
  private page?: PageSnapshot;
  /** What the model typed into password fields so far, to hide wherever it repeats it later. */
  private typedPasswords = new Set<string>();
  private ended = false;
  /** Prompt and reply text on the model spans. Off with ORBIT_OTEL_CONTENT=false. */
  private readonly content: boolean;

  /**
   * @param mask the run's secret masking; a function, so masking can start
   *   once the secrets are read (a task whose secret is missing still gets a span)
   */
  constructor(task: string, private readonly mask: (text: string) => string, info: RunInfo) {
    this.content = contentSetting();
    // The caller's active span (an eval, a request handler) becomes the parent.
    const parent = context.active();
    this.runSpan = tracer().startSpan("orbit.run", {}, parent);
    this.runContext = trace.setSpan(parent, this.runSpan);
    if (this.runSpan.isRecording()) this.traceId = this.runSpan.spanContext().traceId;
    this.set(this.runSpan, {
      [SC.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.AGENT,
      [SC.AGENT_NAME]:              "orbit",
      [SC.INPUT_VALUE]:             task,
      [SC.INPUT_MIME_TYPE]:         "text/plain",
      "orbit.run_id":               info.runId,
      "orbit.model":                info.model,
      "orbit.provider":             info.provider,
      "orbit.max_steps":            info.maxSteps,
    });
  }

  // ── Steps ───────────────────────────────────────

  startStep(number: number): void {
    this.endStep("ok");
    const span = tracer().startSpan(`step ${number}`, {}, this.runContext);
    this.set(span, { [SC.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.CHAIN, "orbit.step": number });
    this.step = { span, context: trace.setSpan(this.runContext, span), number };
    this.page = undefined;
  }

  /** The page the model is about to be shown, already masked. */
  stepPage(view: PageSnapshot, activeSubtask?: string): void {
    this.page = view;
    if (!this.step) return;
    this.set(this.step.span, {
      [SC.INPUT_VALUE]:       view.title ? `${view.title} (${view.url})` : view.url,
      "orbit.page.url":       view.url,
      "orbit.page.title":     view.title,
      "orbit.page.elements":  view.elements.length,
      "orbit.subtask":        activeSubtask,
    });
  }

  /** What the model decided this step: its reason and the plan. */
  stepDecision(thought: string | undefined, subtasks: Subtask[]): void {
    if (!this.step) return;
    this.set(this.step.span, {
      [SC.OUTPUT_VALUE]: thought && this.learnTyped(thought),
      "orbit.plan":      subtasks.length ? this.learnTyped(JSON.stringify(subtasks)) : undefined,
    });
  }

  endStep(outcome: StepOutcome, error?: string): void {
    const step = this.step;
    if (!step) return;
    this.step = undefined;
    this.set(step.span, { "orbit.step.outcome": outcome });
    this.finish(step.span, outcome === "failed" ? error ?? "The step failed" : undefined);
  }

  /** Something worth knowing that is not an action: a retry, a rollback, a model error. */
  note(text: string): void {
    this.current().span.addEvent("orbit.note", { message: this.clean(text) });
  }

  // ── Model calls ─────────────────────────────────

  /**
   * The client, with a span around every request. Wrap it inside the
   * secrets' masking client, so the messages it records are already masked.
   */
  tracingClient(llm: LLMClient, configured: { provider: string; model: string }): LLMClient {
    return {
      name: llm.name,
      chat: async (messages, options) => {
        const parent = this.current();
        const span = tracer().startSpan(`chat ${configured.model}`, {}, parent.context);
        if (span.isRecording()) this.set(span, this.requestAttributes(messages, configured));
        try {
          const reply = await context.with(trace.setSpan(parent.context, span), () => llm.chat(messages, options));
          if (span.isRecording()) this.set(span, this.replyAttributes(reply, configured));
          this.finish(span);
          return reply;
        } catch (err) {
          this.fail(span, err);
          throw err;
        }
      },
    };
  }

  private requestAttributes(messages: ChatMessage[], configured: { provider: string; model: string }): Attributes {
    const attributes: Attributes = {
      [SC.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.LLM,
      [SC.LLM_PROVIDER]:            PROVIDER[configured.provider] ?? configured.provider,
      [SC.LLM_MODEL_NAME]:          configured.model,
      "gen_ai.operation.name":      "chat",
      "gen_ai.provider.name":       PROVIDER[configured.provider] ?? configured.provider,
      "gen_ai.request.model":       configured.model,
      "orbit.llm.images":           messages.reduce((n, m) => n + (m.images?.length ?? 0), 0),
    };
    // Learned with or without content: the reasons, notes and answer are always sent.
    for (const m of messages) this.learnTyped(m.content);
    if (!this.content) return attributes;
    messages.forEach((m, i) => {
      attributes[`${SC.LLM_INPUT_MESSAGES}.${i}.${SC.MESSAGE_ROLE}`] = m.role;
      attributes[`${SC.LLM_INPUT_MESSAGES}.${i}.${SC.MESSAGE_CONTENT}`] = m.content;
    });
    const last = messages[messages.length - 1];
    if (last) {
      attributes[SC.INPUT_VALUE] = last.content;
      attributes[SC.INPUT_MIME_TYPE] = "text/plain";
    }
    return attributes;
  }

  private replyAttributes(reply: LLMReply, configured: { provider: string; model: string }): Attributes {
    const provider = reply.provider ?? configured.provider;
    const model = reply.model ?? configured.model;
    const attributes: Attributes = {
      [SC.LLM_PROVIDER]:      PROVIDER[provider] ?? provider,
      [SC.LLM_MODEL_NAME]:    model,
      "gen_ai.response.model": model,
    };
    if (reply.usage) {
      const { inputTokens, outputTokens } = reply.usage;
      Object.assign(attributes, {
        [SC.LLM_TOKEN_COUNT_PROMPT]:     inputTokens,
        [SC.LLM_TOKEN_COUNT_COMPLETION]: outputTokens,
        [SC.LLM_TOKEN_COUNT_TOTAL]:      inputTokens + outputTokens,
        "gen_ai.usage.input_tokens":     inputTokens,
        "gen_ai.usage.output_tokens":    outputTokens,
      });
      if (reply.price) {
        const prompt = (inputTokens * reply.price.input) / 1e6;
        const completion = (outputTokens * reply.price.output) / 1e6;
        Object.assign(attributes, {
          [SC.LLM_COST_PROMPT]:     prompt,
          [SC.LLM_COST_COMPLETION]: completion,
          [SC.LLM_COST_TOTAL]:      prompt + completion,
        });
      }
    }
    const text = this.learnTyped(reply.text);
    if (this.content) {
      Object.assign(attributes, {
        [`${SC.LLM_OUTPUT_MESSAGES}.0.${SC.MESSAGE_ROLE}`]:    "assistant",
        [`${SC.LLM_OUTPUT_MESSAGES}.0.${SC.MESSAGE_CONTENT}`]: text,
        [SC.OUTPUT_VALUE]:     text,
        [SC.OUTPUT_MIME_TYPE]: "application/json",
      });
    }
    return attributes;
  }

  /**
   * Learns what the model typed into a password field from its raw reply
   * (and a repair round's copy of it), which holds that text as written;
   * Orbit's own prompt shows it as dots. Returns the text as it is: set()
   * hides it, after the secrets' masking.
   */
  private learnTyped(text: string): string {
    if (this.page) for (const typed of typedIntoPasswords(text, this.page)) this.typedPasswords.add(typed);
    return text;
  }

  /** The text with every password typed so far replaced by dots, as written or JSON-escaped. */
  private hideKnown(text: string): string {
    let out = text;
    for (const typed of this.typedPasswords) {
      // As it appears inside the JSON reply: escaped.
      const escaped = JSON.stringify(typed).slice(1, -1);
      out = out.split(escaped).join(DOTS);
      if (escaped !== typed) out = out.split(typed).join(DOTS);
    }
    return out;
  }

  // ── Actions ─────────────────────────────────────

  /** A span for one action. `view` is the masked page the action was chosen on. */
  startAction(action: AgentAction, description: string, view: PageSnapshot): ActionSpan {
    const parent = this.current();
    const span = tracer().startSpan(action.action, {}, parent.context);
    if (span.isRecording()) {
      const shown = redact(action, view);
      this.set(span, {
        [SC.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.TOOL,
        [SC.TOOL_NAME]:               action.action,
        [SC.TOOL_PARAMETERS]:         JSON.stringify(shown),
        [SC.INPUT_VALUE]:             description,
        [SC.INPUT_MIME_TYPE]:         "text/plain",
        "orbit.page.url":             view.url,
      });
    }
    return new ActionSpan(span, trace.setSpan(parent.context, span), (s, a) => this.set(s, a), (s, e) => this.finish(s, e));
  }

  // ── The run ─────────────────────────────────────

  /** Ends the run span (and an open step). Safe to call twice: only the first counts. */
  endRun(end?: RunEnd): void {
    if (this.ended) return;
    this.ended = true;
    if (!end) {
      this.endStep("failed", "The run ended unexpectedly");
      this.finish(this.runSpan, "The run ended unexpectedly");
      return;
    }
    this.endStep(end.success ? "finished" : "failed", end.error);
    const outcome = end.success ? "success" : end.violation ? "blocked" : "failed";
    this.set(this.runSpan, {
      [SC.OUTPUT_VALUE]:          end.data !== undefined ? JSON.stringify(end.data) : end.answer,
      [SC.OUTPUT_MIME_TYPE]:      end.data !== undefined ? "application/json" : end.answer !== undefined ? "text/plain" : undefined,
      "orbit.outcome":            outcome,
      "orbit.success":            end.success,
      "orbit.steps":              end.steps,
      "orbit.error":              end.error,
      "orbit.violation.stage":    end.violation?.stage,
      "orbit.violation.reason":   end.violation?.reason,
      "orbit.tokens.prompt":      end.tokens?.prompt,
      "orbit.tokens.completion":  end.tokens?.completion,
      "orbit.tokens.estimated":   end.tokens?.estimated,
      "orbit.cost_usd":           end.costUsd,
    });
    this.finish(this.runSpan, end.success ? undefined
      : end.violation ? `Stopped by a guardrail (${end.violation.stage}): ${end.violation.reason}`
      : end.error ?? "The task was not completed");
  }

  // ── Helpers ─────────────────────────────────────

  private current(): { span: Span; context: Context } {
    return this.step ?? { span: this.runSpan, context: this.runContext };
  }

  /**
   * Free text a span gets: the run's secrets, then the passwords the model
   * typed, which it may repeat anywhere. Secrets first: dots put inside a
   * secret by a password that is part of it would stop the masking from
   * finding the rest.
   */
  private clean(text: string): string {
    return this.hideKnown(this.mask(text));
  }

  /**
   * Sets attributes, dropping undefined ones. Free text goes through clean();
   * values Orbit fills from a fixed list (kinds, MIME types, model names, ids,
   * outcomes) only through the secrets' masking, which ignores short values:
   * a one-letter password must not turn "text/plain" into "text/pl••••••in".
   */
  private set(span: Span, attributes: Record<string, AttributeValue | undefined>): void {
    if (!span.isRecording()) return;
    for (const [key, value] of Object.entries(attributes)) {
      if (value === undefined) continue;
      span.setAttribute(key, typeof value !== "string" ? value : isFixed(key) ? this.mask(value) : this.clean(value));
    }
  }

  private finish(span: Span, error?: string): void {
    span.setStatus(error === undefined ? { code: SpanStatusCode.OK } : { code: SpanStatusCode.ERROR, message: this.clean(error) });
    span.end();
  }

  private fail(span: Span, err: unknown): void {
    const message = this.clean(err instanceof Error ? err.message : String(err));
    span.addEvent("exception", {
      "exception.type":    err instanceof Error ? err.name : typeof err,
      "exception.message": message,
    });
    this.finish(span, message);
  }
}

/** One action's span; a guardrail that stops the action gets a span under it. */
export class ActionSpan {
  private ended = false;

  constructor(
    private readonly span: Span,
    private readonly context: Context,
    private readonly set: (span: Span, attributes: Record<string, AttributeValue | undefined>) => void,
    private readonly finish: (span: Span, error?: string) => void,
  ) {}

  /**
   * A span for a guardrail that stopped this action. Call what it returns
   * with the answer, or `{ error }` when asking failed (an approve function
   * that threw): nobody refused then, so it is not recorded as a refusal.
   */
  guardrail(stage: string, reason: string, question: string, url?: string): (approved: boolean | { error: unknown }, decidedBy: Decider) => void {
    const span = tracer().startSpan(`guardrail ${stage}`, {}, this.context);
    this.set(span, {
      [SC.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.GUARDRAIL,
      [SC.INPUT_VALUE]:             reason,
      [SC.INPUT_MIME_TYPE]:         "text/plain",
      "orbit.guardrail.stage":      stage,
      "orbit.guardrail.reason":     reason,
      "orbit.guardrail.question":   question,
      "orbit.guardrail.url":        url,
    });
    return (approved, decidedBy) => {
      if (typeof approved !== "boolean") {
        const error = approved.error instanceof Error ? approved.error.message : String(approved.error);
        this.set(span, { "orbit.guardrail.decision": "error", "orbit.guardrail.decided_by": decidedBy, "orbit.guardrail.error": error });
        this.finish(span, error);
        return;
      }
      this.set(span, {
        [SC.OUTPUT_VALUE]:             approved ? "approved" : "refused",
        "orbit.guardrail.decision":    approved ? "approved" : "refused",
        "orbit.guardrail.decided_by":  decidedBy,
      });
      // The guardrail did its job either way: its span is not an error.
      this.finish(span);
    };
  }

  /** Ends the span; only the first call counts. */
  end(outcome: ActionOutcome, details: { error?: string; url?: string; answer?: string; data?: unknown } = {}): void {
    if (this.ended) return;
    this.ended = true;
    this.set(this.span, {
      "orbit.action.outcome": outcome,
      "orbit.page.url_after": details.url,
      [SC.OUTPUT_VALUE]:      details.data !== undefined ? JSON.stringify(details.data) : details.answer ?? details.error ?? outcome,
    });
    this.finish(this.span, outcome === "failed" || outcome === "blocked" ? details.error ?? `The action was ${outcome}` : undefined);
  }
}

function tracer() {
  return trace.getTracer(TRACER, VERSION);
}

/** The text of every type action in a raw model reply that targets a password field of the page. */
function typedIntoPasswords(raw: string, page: PageSnapshot): string[] {
  const passwords = new Set(page.elements.filter((e) => e.type === "password").map((e) => e.orbitId));
  if (!passwords.size) return [];
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!value || typeof value !== "object") return;
    const o = value as Record<string, unknown>;
    if (o.action === "type" && typeof o.text === "string" && o.text && passwords.has(Number(o.orbitId))) found.push(o.text);
    Object.values(o).forEach(visit);
  };
  // A reply that is not JSON (a repair round's bad reply) is searched for JSON objects inside it.
  for (const candidate of [raw, ...(raw.match(/\{[\s\S]*\}/g) ?? [])]) {
    try {
      visit(JSON.parse(candidate.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")));
      break;
    } catch { /* not JSON; try the next candidate */ }
  }
  return [...new Set(found)];
}
