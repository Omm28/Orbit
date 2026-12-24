// ──────────────────────────────────────────────────
//  Orbit – One run of the agent loop
//
//  Each step: recover if the last few steps failed, look at the page, ask
//  the model what to do, run the actions it returned (through the
//  guardrails), and save a checkpoint when a subtask is done. Agent sets up
//  the browser and the parts below, and builds the result from this state.
// ──────────────────────────────────────────────────

import { BrowserContext, Page } from "playwright";
import { Browser } from "../browser/Browser";
import { PageManager } from "../browser/PageManager";
import { NavigationGuard } from "../browser/NavigationGuard";
import { classifyLlmError, providerMessage, retryAfterMs } from "../llm/FallbackClient";
import { keyHelp } from "../llm/models";
import { stopReason } from "../utils/limit";
import { TraceRecorder } from "../trace/Trace";
import type { ActionSpan, Decider, RunTelemetry } from "../telemetry/RunTelemetry";
import { AgentAction, ChatImage, FinishAction, PageSnapshot, SessionState, StepResult } from "../types";
import { ask, isNonInteractive, readLine } from "../utils/hitl";
import { getOutputMode, logger, progress } from "../utils/logger";
import { MetricsTracker } from "../utils/metrics";
import { CheckpointManager } from "./CheckpointManager";
import { actionPhrase, describeAction, redact, sameElement } from "./describe";
import { Executor } from "./Executor";
import { ModelOutputError, Planner } from "./Planner";
import { isSafetyViolation } from "./SafetyViolation";
import { Secrets } from "./secrets";

/** How many guardrails one action may be approved past before Orbit stops asking. */
const MAX_APPROVALS = 3;
/** How many paused requests one action may send, each with its own yes. Real flows send a handful. */
const MAX_REQUESTS = 25;

export interface RunSettings {
  maxSteps:             number;
  maxRetries:           number;
  providerRetries:      number;
  providerRetryDelayMs: number;
  vision:               boolean;
  nonInteractive?:      boolean;
  /** Who answers a guardrail's question: the terminal by default, or the voice window. */
  approve?:             (question: string) => Promise<boolean>;
  /** Name of the model provider, for the "how to fix your key" hint; none for a client of the caller's own. */
  provider?:            string;
  /** Stops the run when aborted. */
  signal?:              AbortSignal;
}

export interface RunParts {
  browser:         Browser;
  context:         BrowserContext;
  pageManager:     PageManager;
  navigationGuard: NavigationGuard;
  planner:         Planner;
  executor:        Executor;
  checkpoints:     CheckpointManager;
  metrics:         MetricsTracker;
  recorder?:       TraceRecorder;
  /** Checks the finish action's data against the caller's output schema. */
  checkOutput?:    (data: unknown) => { ok: true } | { ok: false; problem: string };
  /** The task's {{secret:NAME}} values, masked in everything the run formats. */
  secrets?:        Secrets;
  /** OpenTelemetry spans for the run; no-ops unless an SDK is recording. */
  telemetry?:      RunTelemetry;
}

type LastResult = { status: "success" | "failed"; error?: string } | undefined;

/** The longest a provider's "retry in N s" hint is honoured; longer means give up. */
const MAX_PROVIDER_WAIT_MS = 120_000;

export class AgentRun {
  readonly session: SessionState;
  success = false;
  answer?: string;
  data?: unknown;
  lastError?: string;
  /** The page open at the end, for final-state inspection and the recording. */
  page: Page | null = null;

  private snapshot: PageSnapshot = { url: "about:blank", title: "", elements: [] };
  private lastResult: LastResult;
  private consecutiveFailures = 0;
  private readonly completedSubtasks = new Set<string>();
  private shownPlan = "";
  private readonly views = new WeakMap<PageSnapshot, PageSnapshot>();

  constructor(
    private readonly task: string,
    private readonly settings: RunSettings,
    private readonly parts: RunParts,
    outputSchema?: object,
  ) {
    this.session = { visitedUrls: [], stepCount: 0, outputSchema };
  }

  /**
   * The snapshot with secrets masked, for everything that turns the page into
   * text: the prompt, action labels, the trace. Masking before that formatting
   * matters: once a value is JSON-escaped or cut to 40 characters, it no
   * longer matches. The raw snapshot stays for the executor and checkpoints.
   */
  private view(snapshot: PageSnapshot): PageSnapshot {
    const secrets = this.parts.secrets;
    if (!secrets) return snapshot;
    let masked = this.views.get(snapshot);
    if (!masked) this.views.set(snapshot, (masked = secrets.maskDeep(snapshot)));
    return masked;
  }

  /** Something worth knowing that is not an action, for the trace and the run's span. */
  private note(text: string): void {
    this.parts.recorder?.note(text);
    this.parts.telemetry?.note(text);
  }

  private maskUrl(url: string | undefined): string | undefined {
    return url === undefined || !this.parts.secrets ? url : this.parts.secrets.mask(url);
  }

  /** Runs steps until the task is finished or the step limit is reached. Throws on a refused guardrail. */
  async execute(): Promise<void> {
    const { pageManager, planner, recorder, telemetry } = this.parts;
    // A step that throws (a refused guardrail) is ended by the run's span.
    for (let step = 1; step <= this.settings.maxSteps; step++) {
      this.checkStopped();
      logger.info(`Step ${step} / ${this.settings.maxSteps}`);
      this.session.stepCount = step;
      telemetry?.startStep(step);

      if (await this.recover()) {
        telemetry?.endStep("recovered");
        continue;
      }

      const activeSubtask = planner.getActiveSubtask();
      this.snapshot = await this.look(activeSubtask);
      recorder?.startStep(step, this.view(this.snapshot));
      telemetry?.stepPage(this.view(this.snapshot), activeSubtask);
      this.page = await pageManager.getPage().catch(() => null);

      const actions = await this.decide();
      if (!actions) {
        telemetry?.endStep("failed", this.lastError);
        continue;
      }

      const outcome = await this.runActions(step, actions, activeSubtask);
      if (outcome === "finished") {
        telemetry?.endStep("finished");
        return;
      }
      if (outcome === "failed") {
        telemetry?.endStep("failed", this.lastError);
        continue;
      }

      this.consecutiveFailures = 0;
      this.lastResult = { status: "success" };
      await this.checkpointIfSubtaskDone();
      telemetry?.endStep("ok");
    }
    logger.warn(`Reached the step limit (${this.settings.maxSteps}) without finishing.`);
    this.lastError = `Reached the step limit (${this.settings.maxSteps}) without finishing`;
  }

  /** The page as it is now. If it is paused on something it wants to send by itself, that is answered first. */
  private async look(activeSubtask?: string): Promise<PageSnapshot> {
    const { executor } = this.parts;
    for (;;) {
      const snapshot = await executor.look(activeSubtask);
      if (snapshot) return snapshot;
      const nothing: AgentAction = { action: "finish", answer: "" };
      const held = executor.heldRequest(nothing);
      if (held) await this.resolveViolations(nothing, this.snapshot, held, activeSubtask, undefined, "the page sends something by itself");
    }
  }

  /** The caller already has its result when a run is stopped; this keeps what is left of it from acting. */
  private checkStopped(): void {
    if (this.settings.signal?.aborted) throw stopReason(this.settings.signal);
  }

  // ── Recovery ────────────────────────────────────

  /**
   * After maxRetries failed steps in a row, roll back to the last checkpoint
   * (or refresh the page). If that does not help either, ask the user to fix
   * the page by hand, or end the run when nobody can be asked. Returns true
   * when it used up this step.
   */
  private async recover(): Promise<boolean> {
    const failures = this.consecutiveFailures;
    const { maxRetries, nonInteractive } = this.settings;
    const { browser, pageManager, planner, executor, checkpoints, navigationGuard, recorder } = this.parts;

    if (failures > maxRetries + 1) {
      // With an approve callback and no terminal, stdin is not a person: in the MCP server it is the protocol.
      if (isNonInteractive(nonInteractive) || (this.settings.approve && !process.stdin.isTTY)) {
        throw new Error(`Stuck: ${failures} steps in a row failed. Last error: ${this.lastError ?? "unknown"}`);
      }
      logger.warn(`${failures} steps in a row failed. Waiting for the user to fix the page.`);
      await readLine("Orbit is stuck. Fix the page in the browser window (a CAPTCHA, a login), then press Enter to continue...", this.settings.signal);
      this.note("Stuck: paused for the user to fix the page by hand.");
      this.consecutiveFailures = 0;
      this.snapshot = await this.look(planner.getActiveSubtask());
      this.lastResult = { status: "success" };
      return true;
    }

    if (failures !== maxRetries) return false;

    const checkpoint = checkpoints.getLastCheckpoint();
    if (!checkpoint) {
      logger.warn(`${failures} steps in a row failed. Refreshing the page.`);
      this.note(`${failures} failures in a row: refreshed the page.`);
      const refreshed = await executor.run({ action: "refresh" }, this.snapshot);
      // Refreshing the answer to a form sends the form again. That was Orbit's idea, not the user's: no.
      if (refreshed.violation?.stage === "request") await executor.refuseHeldRequest();
      if (refreshed.snapshot) this.snapshot = refreshed.snapshot;
      // One more failure goes on to the stuck check above.
      this.consecutiveFailures++;
      this.lastResult = { status: "failed", error: "The page was refreshed after repeated failures" };
      return true;
    }

    logger.warn(`${failures} steps in a row failed. Going back to the checkpoint after "${checkpoint.subtaskTitle}".`);
    this.note(`${failures} failures in a row: rolled back to the checkpoint after "${checkpoint.subtaskTitle}".`);
    this.consecutiveFailures = 0;
    try {
      await navigationGuard.requests?.refuseAll();
      const restored = checkpoints.restoreCheckpoint(browser, pageManager, checkpoint, (ctx) => navigationGuard.install(ctx));
      restored.catch(() => undefined);
      // A page that sends a form by itself is asked about below; until then it never finishes loading.
      await Promise.race([restored, ...(navigationGuard.requests ? [navigationGuard.requests.navigationHeld()] : [])]);
      this.lastResult = { status: "success" };
    } catch (err: any) {
      // A failed restore (page gone, or now blocked) should not end the run:
      // drop that checkpoint and let the model carry on from here.
      const message = err?.message ?? String(err);
      logger.warn(`Checkpoint restore failed: ${message}`);
      this.note(`Checkpoint restore failed: ${message}`);
      checkpoints.discard(checkpoint);
      this.lastResult = { status: "failed", error: `Checkpoint restore failed: ${message}` };
    }
    this.parts.context = browser.getContext();
    this.snapshot = await this.look(planner.getActiveSubtask());
    return true;
  }

  // ── Decide ──────────────────────────────────────

  /**
   * Asks the model for the next actions. A request that fails (timeout,
   * outage) is retried here with backoff, without using up a step. Returns
   * undefined when the model's reply stayed unusable, which counts as a
   * failed step.
   */
  private async decide(): Promise<AgentAction[] | undefined> {
    const { planner, recorder } = this.parts;
    const vision = await this.visionInput();

    for (let failures = 1; ; failures++) {
      this.checkStopped();
      try {
        const { actions, thought } = await planner.decide(this.task, this.view(this.snapshot), this.session, this.lastResult, vision);
        this.lastResult = undefined;
        recorder?.plan(planner.subtasks, thought);
        this.parts.telemetry?.stepDecision(thought, planner.subtasks);
        this.showPlan();
        if (thought) progress.thought(thought);
        return actions;
      } catch (err) {
        const message = err instanceof ModelOutputError ? err.message : providerMessage(err);
        if (err instanceof ModelOutputError) {
          // Even the repair attempts failed. Count it as a failed step so the
          // usual recovery (checkpoint, then human help) kicks in.
          logger.warn(`The model's reply was unusable after repair attempts: ${message}`);
          this.note(`The model's reply was unusable even after repair attempts: ${message}`);
          this.lastError = `Model output unusable: ${message}`;
          this.consecutiveFailures++;
          return undefined;
        }
        this.lastError = `Model request failed: ${message}`;
        this.note(`Model request failed: ${message}`);
        await this.waitBeforeAskingAgain(err, message, failures);
      }
    }
  }

  /** Waits before the next model request, or throws when retrying cannot help. */
  private async waitBeforeAskingAgain(err: unknown, message: string, failures: number): Promise<void> {
    const { providerRetries, providerRetryDelayMs, provider } = this.settings;
    // A rejected key will not fix itself: stop now, and say how to fix it.
    if (classifyLlmError(err) === "auth") {
      throw new Error(`The model provider rejected the API key. ${message}${provider ? ` ${keyHelp(provider)}` : ""}`);
    }
    if (failures > providerRetries) {
      throw new Error(`Model unavailable after ${failures} attempts: ${message}`);
    }
    // A provider that asks for a longer wait than we would sleep (a daily
    // quota says "retry in 13h") will not recover within this run.
    const hint = retryAfterMs(err);
    if (hint !== undefined && hint > MAX_PROVIDER_WAIT_MS) {
      throw new Error(`Model unavailable: the provider asks to retry in ${formatWait(hint)}. ${message}`);
    }
    // Back off, but wait at least as long as a rate limit asked.
    const delay = Math.max(providerRetryDelayMs * 2 ** (failures - 1), hint ?? 0);
    logger.warn(`Model request failed (${message}). Retrying in ${Math.round(delay / 1000)}s (${failures}/${providerRetries}).`);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  /** A screenshot for the model when the element list is not enough. */
  private async visionInput(): Promise<{ image: ChatImage; reason: string } | undefined> {
    const reason = this.settings.vision ? visionReason(this.snapshot, this.consecutiveFailures) : undefined;
    if (!reason) return undefined;
    try {
      const image = await this.parts.pageManager.screenshotForModel();
      logger.info(`Sending a screenshot to the model: ${reason}.`);
      this.note(`Sent a screenshot to the model because ${reason}.`);
      return { image, reason };
    } catch (err: any) {
      logger.warn(`Could not take a screenshot for the model: ${err.message ?? err}`);
      return undefined;
    }
  }

  private showPlan(): void {
    const plan = JSON.stringify(this.parts.planner.subtasks);
    if (plan === this.shownPlan) return;
    this.shownPlan = plan;
    progress.plan(this.parts.planner.subtasks);
  }

  // ── Act ─────────────────────────────────────────

  /** Runs the model's actions in order; stops at the first failure or at finish. */
  private async runActions(step: number, actions: AgentAction[], activeSubtask?: string): Promise<"ok" | "failed" | "finished"> {
    const { planner, metrics, executor, recorder } = this.parts;
    // The model chose every orbitId in the bundle from this snapshot.
    const decided = this.snapshot;

    for (const [i, action] of actions.entries()) {
      this.checkStopped();
      const stepLabel = i === 0 ? step : undefined;
      // Each action re-numbers the page. If an element a later action
      // targets is no longer the one the model saw under that number, stop
      // and let the model look again, rather than act on whatever now holds the id.
      if (i > 0 && "orbitId" in action && !sameElement(decided, this.snapshot, action.orbitId)) {
        logger.warn(`The page changed; skipping the rest of the actions from ${describeAction(action, this.view(decided))}.`);
        this.note(`The page changed during the bundle; skipped the remaining actions from ${action.action} ${action.orbitId}.`);
        return "ok";
      }
      const shown = this.view(this.snapshot);
      planner.recordAction(redact(action, shown), describeAction(action, shown));
      metrics.recordAction();
      logger.action(describeAction(action, shown));

      const span = this.parts.telemetry?.startAction(action, describeAction(action, shown), shown);
      if (action.action === "finish") {
        // Not finished while something the page wants to send is still waiting for an answer.
        const held = executor.heldRequest(action);
        if (held) {
          try {
            const { result } = await this.resolveViolations(action, this.snapshot, held, activeSubtask, stepLabel, "finish", span);
            if (result.snapshot) this.snapshot = result.snapshot;
          } catch (err) {
            span?.end("blocked", { error: isSafetyViolation(err) ? err.reason : String(err) });
            throw err;
          }
        }
        this.checkStopped();
        return this.finish(action, stepLabel, span);
      }

      const before = this.snapshot;
      const text = describeAction(action, this.view(before));
      let outcome: { result: StepResult; approved: boolean };
      try {
        const first = await executor.run(action, before, { activeSubtask });
        outcome = await this.resolveViolations(action, before, first, activeSubtask, stepLabel, text, span);
      } catch (err) {
        // A refused guardrail ends the run from here; anything else is a failure.
        span?.end(isSafetyViolation(err) ? "blocked" : "failed", { error: isSafetyViolation(err) ? err.reason : err instanceof Error ? err.message : String(err) });
        throw err;
      }
      const { result, approved } = outcome;

      if (result.snapshot?.url && result.snapshot.url !== before.url) {
        this.session.visitedUrls.push(result.snapshot.url);
      }
      recorder?.action({
        action:     redact(action, this.view(before)),
        description: text,
        outcome:    result.error ? "failed" : approved ? "approved" : "ok",
        error:      result.error,
        screenshot: result.screenshotPath,
        url:        this.maskUrl(result.snapshot?.url),
      });
      progress.action(stepLabel, text, result.error ? "failed" : approved ? "approved" : "ok");
      span?.end(result.error ? "failed" : approved ? "approved" : "ok", { error: result.error, url: this.maskUrl(result.snapshot?.url) });

      if (result.error) {
        progress.detail(result.error);
        this.lastError = result.error;
        this.snapshot = result.snapshot ?? this.snapshot;
        this.lastResult = { status: "failed", error: result.error };
        this.consecutiveFailures++;
        return "failed";
      }
      if (result.snapshot) this.snapshot = result.snapshot;
    }
    return "ok";
  }

  /**
   * Asks the user about each guardrail the action ran into. An approved
   * action can run into another one (an approved click whose page then
   * redirects), so it asks again, up to a limit. Throws the violation when
   * the user (or non-interactive mode) says no.
   */
  private async resolveViolations(
    action: AgentAction,
    snapshot: PageSnapshot,
    first: StepResult,
    activeSubtask: string | undefined,
    stepLabel: number | undefined,
    text: string,
    span?: ActionSpan,
  ): Promise<{ result: StepResult; approved: boolean }> {
    const { executor, recorder, pageManager } = this.parts;
    let result = first;
    let approved = false;

    // A request needs its own yes each time, so those do not use up the limit
    // that keeps one action from being repeated forever.
    let requests = 0;
    // The action itself has its yes; a request that was in its way must not bring the question back.
    let cleared = false;
    for (let round = 0; result.violation; round++) {
      const violation = result.violation;
      if (violation.stage === "request" && ++requests <= MAX_REQUESTS) round--;
      logger.info(`Guardrail (${violation.stage}): ${violation.reason}`);
      progress.action(stepLabel, text, "blocked");
      progress.detail(violation.reason, "red");

      const question =
        violation.stage === "post-action" ? "The page this led to looks risky. Continue the task anyway?"
        : violation.stage === "request" && violation.question ? violation.question
        : violation.stage === "network" && violation.url ? `Allow opening ${this.maskUrl(violation.url)} once?`
        : `Allow ${actionPhrase(action, this.view(snapshot))} once?`;
      const unattended = isNonInteractive(this.settings.nonInteractive);
      const tooMany = violation.stage === "request" ? requests > MAX_REQUESTS : round >= MAX_APPROVALS;
      // A yes could not change this: the file would still not be uploaded.
      const never = violation.final === true;
      if (never) progress.detail("Not run: this is never allowed, whoever asks.");
      else if (tooMany) progress.detail(`Not run: this one action has already been approved ${violation.stage === "request" ? MAX_REQUESTS : MAX_APPROVALS} times, which is the limit.`);
      else if (unattended) progress.detail("Not run: this run is non-interactive, so nobody can approve it.");
      const decided = span?.guardrail(violation.stage, violation.reason, question, violation.url);
      let yes: boolean | { error: unknown } = false;
      let decidedBy: Decider = never ? "policy" : tooMany ? "approval-limit" : unattended ? "non-interactive" : this.settings.approve ? "approve-callback" : "user";
      try {
        if (decidedBy === "approve-callback") yes = (await this.settings.approve!(question)) === true;
        else if (decidedBy === "user") {
          // The terminal has just shown what is in the request, on the line above.
          const answer = await ask(violation.stage === "request" && getOutputMode() !== "silent" ? `      ${question.slice(violation.reason.length).replace(/^\. /, "")}` : question, { nonInteractive: this.settings.nonInteractive, signal: this.settings.signal });
          yes = answer.yes;
          // A closed stdin (cron, CI, `< /dev/null`) answers no without anyone deciding.
          if (!answer.answered) decidedBy = "non-interactive";
        }
      } catch (error) {
        // Whoever should have answered could not: that is not a yes.
        yes = { error };
        const problem = `Could not get an answer, so it was not allowed: ${error instanceof Error ? error.message : error}`;
        progress.detail(problem);
        logger.warn(problem);
        this.note(problem);
      } finally {
        decided?.(yes, decidedBy);
      }
      this.checkStopped();
      if (yes !== true) {
        // First, so the page can be looked at again.
        if (violation.stage === "request") await executor.refuseHeldRequest();
        // A pre-action block stops before anything ran, so there is no picture yet:
        // take one, with the element the model wanted outlined.
        const screenshot = result.screenshotPath ?? (recorder
          ? await pageManager.takeScreenshot(violation.stage === "pre-action" && "orbitId" in action ? action.orbitId : undefined).catch(() => undefined)
          : undefined);
        recorder?.action({
          action: redact(action, this.view(snapshot)), description: text,
          outcome: "blocked", guardrail: { stage: violation.stage, message: violation.reason },
          screenshot, url: this.maskUrl(result.snapshot?.url ?? snapshot.url),
        });
        throw violation;
      }
      this.note(`Guardrail (${violation.stage}) overridden by the user: ${violation.reason}`);
      approved = true;

      if (violation.stage === "post-action") {
        result = { ...result, error: undefined, violation: undefined };
      } else if (violation.stage === "request") {
        // Still paused in the browser: send that very request.
        // What is still to run is result.action: after an approved page load that is the page load, not the click that led to it.
        result = await executor.sendHeldRequest(violation, { action: violation.beforeAction ? result.action : action, snapshot }, { activeSubtask, approved: cleared });
      } else if (violation.stage === "network" && violation.url) {
        // The action already ran; only its navigation was stopped. Let that
        // one navigation through (see Executor.allowNavigation).
        cleared = true;
        result = await executor.allowNavigation({ url: violation.url, method: violation.method }, { activeSubtask });
      } else {
        cleared = true;
        result = await executor.run(action, snapshot, { approved: true, activeSubtask });
      }
    }
    return { result, approved };
  }

  /** Accepts the finish action, unless its data does not match the output schema. */
  private finish(action: FinishAction, stepLabel: number | undefined, span?: ActionSpan): "finished" | "failed" {
    const { recorder, checkOutput } = this.parts;
    const check = checkOutput?.(action.data);
    if (check && !check.ok) {
      // Not done yet: tell the model what is wrong with its data.
      logger.warn(`Finish rejected: ${check.problem}`);
      recorder?.action({ action, outcome: "failed", error: check.problem });
      progress.action(stepLabel, "finish", "failed");
      progress.detail(`The result does not match the schema: ${check.problem}`);
      this.lastError = `Finish rejected: ${check.problem}`;
      this.lastResult = { status: "failed", error: this.lastError };
      this.consecutiveFailures++;
      span?.end("failed", { error: this.lastError });
      return "failed";
    }
    recorder?.action({ action, outcome: "finish" });
    // With no schema asked for, a model that puts its result in "data"
    // instead of "answer" still found it: keep it as the answer, in words.
    this.answer = action.answer ?? (!checkOutput && action.data !== undefined ? answerFromData(action.data) : undefined);
    this.data = action.data;
    this.lastError = undefined; // earlier, recovered failures are not the run's error
    this.success = true;
    logger.success(`Task complete.${action.answer !== undefined ? ` Answer: ${action.answer}` : ""}`);
    span?.end("finish", { answer: this.answer, data: this.data });
    return "finished";
  }

  /** Saves a checkpoint the first time each subtask is marked done. */
  private async checkpointIfSubtaskDone(): Promise<void> {
    const done = this.parts.planner.subtasks.find((s) => s.status === "done" && !this.completedSubtasks.has(s.title));
    if (!done) return;
    logger.info(`Subtask done: "${done.title}". Saving a checkpoint.`);
    await this.parts.checkpoints.saveCheckpoint(this.parts.context, done.title, this.snapshot.url);
    this.completedSubtasks.add(done.title);
  }
}

function formatWait(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  return minutes >= 120 ? `${Math.round(minutes / 60)} h` : `${minutes} min`;
}

/**
 * Why the model should see a screenshot this step, or undefined when the
 * element list is enough. Text-only is the default because images cost
 * far more tokens.
 */
export function visionReason(snapshot: PageSnapshot, consecutiveFailures: number): string | undefined {
  if (!/^(https?|file):/.test(snapshot.url)) return undefined;
  if (snapshot.elements.length === 0) return "no interactive elements were found on the page";
  if (consecutiveFailures >= 2) return `the last ${consecutiveFailures} steps failed`;
  return undefined;
}

/** {"name":"Swift 14","price":"$879"} as "name: Swift 14, price: $879". */
export function answerFromData(data: unknown): string {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    return Object.entries(data).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ");
  }
  return typeof data === "string" ? data : JSON.stringify(data);
}
