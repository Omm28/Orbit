// ──────────────────────────────────────────────────
//  Orbit – Agent
//  The public entry point: sets up the browser, policy and model for a
//  run, hands the loop to AgentRun, and builds the result.
// ──────────────────────────────────────────────────

import path from "path";
import fs   from "fs";
import { BrowserContext, Page } from "playwright";
import { Browser, BrowserOptions } from "../browser/Browser";
import { PageManager } from "../browser/PageManager";
import { BlockedNavigation, NavigationGuard } from "../browser/NavigationGuard";
import { RequestGuard, SentRequest } from "../guard/RequestGuard";
import { FallbackClient, withTimeout } from "../llm/FallbackClient";
import { LLMClient } from "../llm/LLMClient";
import { PROVIDERS, Provider, modelFor } from "../llm/models";
import { RunTrace, TraceRecorder } from "../trace/Trace";
import type { RunTelemetry } from "../telemetry/RunTelemetry";
import { tracerRegistered } from "../telemetry/registered";
import { logger, progress } from "../utils/logger";
import { MetricsTracker, MetricsSummary, formatCost, formatDuration } from "../utils/metrics";
import { runId } from "../utils/runId";
import { envFlag, setting } from "../utils/env";
import { MAX_TIMER_MS, stopReason, unlessStopped, within } from "../utils/limit";
import { AgentRun } from "./AgentRun";
import { CheckpointManager } from "./CheckpointManager";
import { Executor } from "./Executor";
import { Guardrails } from "./Guardrails";
import { compileOutputSchema } from "./OutputSchema";
import { Planner } from "./Planner";
import { checkPolicy, hostOnly, loadPolicy, SafetyPolicy } from "./Policy";
import { SafetyStage, SafetyViolation, isSafetyViolation } from "./SafetyViolation";
import { Secrets } from "./secrets";

/** The run's last line when a guardrail ended it; the blocked action is printed just above. */
const STOPPED: Record<SafetyStage, string> = {
  "pre-action":  "Stopped before a risky action",
  "network":     "Stopped before loading a page that is not allowed",
  "request":     "Stopped before it was sent",
  "post-action": "Stopped on a page that looks risky",
};

/** A page stuck in a loop must not keep a finished run from ending. */
const INSPECT_LIMIT_MS = 60_000;
const INSPECT_STOPPED_MS = 5_000;

export interface AgentOptions {
  headless?:      boolean;
  screenshotDir?: string;
  maxSteps?:      number;
  maxRetries?:    number;
  recordVideo?:   boolean;
  videoDir?:      string;
  /** Use this model client instead of building one from LLM_PROVIDER (tests, custom providers). */
  llm?:           LLMClient;
  /** Model provider when llm is not given: gemini, openai or ollama. Defaults to LLM_PROVIDER, then gemini. */
  provider?:      string;
  /** Safety policy, or the path of a policy JSON file. Defaults to ORBIT_POLICY, then ./orbit.policy.json, then the built-in defaults. */
  policy?:        SafetyPolicy | string;
  /** Extra domains the agent may visit on top of the policy's allowlist (the CLI's --allow). */
  allowDomains?:  string[];
  /** How many times in a row a model request may fail (timeout, outage) before the run ends. */
  providerRetries?:      number;
  /** Wait before the first retry after a failed model request; doubles each time. */
  providerRetryDelayMs?: number;
  /**
   * Send a screenshot to the model when the element list is empty or the
   * last two steps failed (vision fallback). Needs a vision-capable model.
   */
  vision?:        boolean;
  /**
   * Never ask the user anything: blocked actions are refused and a stuck
   * run does not pause. Defaults to NON_INTERACTIVE=true in the environment.
   */
  nonInteractive?: boolean;
  /**
   * Answers a guardrail's question ("Allow clicking Buy now once?") instead of
   * the terminal. Resolve false for anything but a clear yes.
   */
  approve?:       (question: string) => Promise<boolean>;
  /** Write an HTML + JSON trace of the run (steps, plan, actions, guardrail decisions, screenshots). */
  trace?:         boolean;
  traceDir?:      string;
  /** Where downloadFile saves files. Defaults to DOWNLOAD_DIR, then ./downloads. */
  downloadDir?:   string;
  /** Playwright's own launch and context options: a proxy, a phone, a saved sign-in (context.storageState). */
  browser?:       BrowserOptions;
}

export interface RunOptions {
  /**
   * Called with the active page just before the browser closes, whether the
   * run succeeded or not. Whatever it returns comes back as finalState.
   */
  inspectFinalState?: (ctx: { page: Page | null; context: BrowserContext }) => Promise<unknown>;
  /**
   * JSON Schema for a structured result. The model must finish with "data"
   * matching it, and the run returns that data. A Zod schema can be passed
   * as z.toJSONSchema(schema).
   */
  outputSchema?: object;
  /** Stops the run when aborted: what is waiting for a yes is dropped, the browser closes, and run() returns. */
  signal?: AbortSignal;
  /** Stops the run the same way after this long. No limit by default. */
  timeoutMs?: number;
}

export interface AgentRunResult {
  success:      boolean;
  stepCount:    number;
  visitedUrls:  string[];
  error?:       string;
  /** Present when the run ended because a guardrail blocked an action. */
  violation?:   SafetyViolation;
  /** The "answer" from the finish action, when the task asked for information. */
  answer?:      string;
  /** The finish "data", validated against RunOptions.outputSchema. */
  data?:        unknown;
  /** What RunOptions.inspectFinalState returned. */
  finalState?:  unknown;
  /** Every request that could change something: what was sent, what you approved, what was refused. */
  requests?:    SentRequest[];
  /** Pages the policy kept from loading, also those a page tried on its own. */
  blockedNavigations?: BlockedNavigation[];
  /** The HTML trace, when tracing was on. trace.json is next to it. */
  tracePath?:   string;
  /** The same trace as an object. */
  trace?:       RunTrace;
  /** The run's OpenTelemetry trace id, when an OpenTelemetry SDK is recording (ORBIT_OTEL, or your own). */
  traceId?:     string;
  metrics?:     MetricsSummary;
}

/** The run result as the CLI (--json) and the MCP tool report it. */
export function summarizeResult(result: AgentRunResult) {
  return {
    success:     result.success,
    answer:      result.answer,
    data:        result.data,
    error:       result.error,
    requests:    result.requests?.length ? result.requests : undefined,
    blockedNavigations: result.blockedNavigations?.length ? result.blockedNavigations : undefined,
    blocked:     result.violation ? { stage: result.violation.stage, reason: result.violation.reason } : undefined,
    steps:       result.stepCount,
    visitedUrls: result.visitedUrls,
  };
}

export class Agent {
  private options:    Required<Omit<AgentOptions, "llm" | "provider" | "policy" | "nonInteractive" | "allowDomains" | "approve" | "browser">>;
  private nonInteractive?: boolean;
  private approve?: (question: string) => Promise<boolean>;
  private llm?:       LLMClient;
  private provider?:  string;
  private policy?:    SafetyPolicy | string;
  private allowDomains?: string[];
  private browserOptions?: BrowserOptions;

  constructor(options: AgentOptions = {}) {
    this.options = {
      headless:      options.headless      ?? envFlag("HEADLESS", false),
      screenshotDir: options.screenshotDir ?? (process.env.SCREENSHOTS_DIR ?? "./screenshots"),
      maxSteps:      options.maxSteps      ?? setting("MAX_STEPS"),
      maxRetries:    options.maxRetries    ?? setting("MAX_RETRIES"),
      recordVideo:   options.recordVideo   ?? envFlag("RECORD_VIDEO", false),
      videoDir:      options.videoDir      ?? (process.env.VIDEO_DIR    ?? "./recordings"),
      providerRetries:      options.providerRetries      ?? setting("LLM_PROVIDER_RETRIES"),
      providerRetryDelayMs: options.providerRetryDelayMs ?? setting("LLM_PROVIDER_RETRY_DELAY_MS"),
      vision:        options.vision        ?? envFlag("ORBIT_VISION", true),
      trace:         options.trace         ?? envFlag("ORBIT_TRACE", false),
      traceDir:      options.traceDir      ?? (process.env.ORBIT_TRACE_DIR ?? "./traces"),
      downloadDir:   options.downloadDir   ?? (process.env.DOWNLOAD_DIR ?? "./downloads"),
    };
    this.llm      = options.llm;
    this.provider = options.provider;
    this.policy   = options.policy;
    this.allowDomains = options.allowDomains;
    this.nonInteractive = options.nonInteractive;
    this.approve = options.approve;
    this.browserOptions = options.browser;
  }

  async run(task: string, runOptions: RunOptions = {}): Promise<AgentRunResult> {
    // Check the schema before launching anything, so a bad one fails fast.
    const checkOutput = runOptions.outputSchema ? compileOutputSchema(runOptions.outputSchema) : undefined;
    const metrics = new MetricsTracker();
    // Names this run's screenshot folder, trace and recording, so runs
    // (including parallel ones in other processes) never overwrite each other.
    const id = runId(task);
    const recorder = this.options.trace ? new TraceRecorder(task) : undefined;
    const provider = (this.provider ?? process.env.LLM_PROVIDER ?? "gemini").toLowerCase();
    const knownProvider = !this.llm && (PROVIDERS as readonly string[]).includes(provider);
    const modelName = this.llm ? (this.llm.name ?? "custom model") : knownProvider ? modelFor(provider as Provider) : provider;
    const model = knownProvider ? `${provider} / ${modelName}` : modelName;

    progress.header(task, model);
    logger.info(`Task: "${task}" (${model})`);

    let run: AgentRun | undefined;
    let pageManager: PageManager | undefined;
    let error: string | undefined;
    let violation: SafetyViolation | undefined;
    let finalState: unknown;
    let requests: RequestGuard | undefined;
    let navigations: NavigationGuard | undefined;
    let secrets = Secrets.none();
    let deactivate = () => {};
    const { timeoutMs } = runOptions;
    const limit = timeoutMs !== undefined && timeoutMs >= 0 && timeoutMs !== Infinity ? new AbortController() : undefined;
    const limitTimer = limit && setTimeout(() => limit.abort(new Error(`Stopped: the run took longer than ${formatDuration(timeoutMs!)}.`)), Math.min(timeoutMs!, MAX_TIMER_MS));
    const signals = [runOptions.signal, limit?.signal].filter((s): s is AbortSignal => !!s);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    // Its own browser, so that two runs of one Agent at the same time do not close each other's.
    const browser = new Browser(this.browserOptions);
    // OpenTelemetry spans, when an SDK is registered to collect them (see
    // telemetry/registered.ts). They mask with whatever secrets are known by
    // then: none until the task's are read.
    const telemetry: RunTelemetry | undefined = tracerRegistered()
      ? new (await import("../telemetry/RunTelemetry")).RunTelemetry(
        task, (text) => secrets.mask(text), { runId: id, model, provider: this.llm ? "custom" : provider, maxSteps: this.options.maxSteps })
      : undefined;

    try {
      // Policy and model first, so a bad policy path or a missing API key
      // fails at once instead of after the browser has opened.
      if (timeoutMs !== undefined && !(timeoutMs >= 0)) throw new Error(`timeoutMs must be a number of milliseconds, 0 or more, not ${timeoutMs}.`);
      const policy = this.resolvePolicy();
      secrets = Secrets.fromTask(task);
      deactivate = secrets.activate();
      const client = this.llm ? timed(this.llm) : FallbackClient.create(provider, process.env.LLM_BACKUP_PROVIDER || undefined);
      // Tracing inside masking: the spans record the messages as the model gets them, masked.
      const llm = secrets.maskingClient(telemetry
        ? telemetry.tracingClient(client, { provider: this.llm ? "custom" : provider, model: modelName })
        : client);
      if (signal?.aborted) throw stopReason(signal);
      await browser.launch(this.options.headless, this.options.recordVideo ? this.options.videoDir : undefined);
      const context = browser.getContext();

      const guardrails      = new Guardrails(policy, (text) => secrets.mask(text));
      const navigationGuard = new NavigationGuard(guardrails, new RequestGuard(
        { mode: policy.requests, allowRequests: policy.allowRequests, riskyKeywords: policy.riskyKeywords },
        (text) => secrets.mask(text),
      ));
      navigations = navigationGuard;
      requests = navigationGuard.requests;
      await navigationGuard.watch(browser.getBrowser());
      await navigationGuard.install(context);
      pageManager = new PageManager(context, path.join(this.options.screenshotDir, id), secrets);

      run = new AgentRun(task, {
        maxSteps:             this.options.maxSteps,
        maxRetries:           this.options.maxRetries,
        providerRetries:      this.options.providerRetries,
        providerRetryDelayMs: this.options.providerRetryDelayMs,
        vision:               this.options.vision,
        nonInteractive:       this.nonInteractive,
        approve:              this.approve,
        provider: this.llm ? this.provider : provider,
        signal,
      }, {
        browser,
        context,
        pageManager,
        navigationGuard,
        planner:     new Planner(llm, metrics, undefined, signal),
        executor:    new Executor(pageManager, { guardrails, navigationGuard, downloadDir: this.options.downloadDir, secrets }),
        checkpoints: new CheckpointManager(),
        metrics,
        recorder,
        checkOutput,
        secrets,
        telemetry,
      }, runOptions.outputSchema);
      await unlessStopped(run.execute(), signal);
      error = run.lastError;
    } catch (err: any) {
      error = err?.message ?? String(err);
      if (isSafetyViolation(err)) violation = err;
      logger.info(`Run ended: ${error}`);
    } finally {
      // Whatever is still paused was never approved.
      await requests?.close();
      // Let the caller (e.g. the eval suite) look at the final page before it goes away.
      if (runOptions.inspectFinalState) {
        try {
          const page = run?.page && !run.page.isClosed() ? run.page : null;
          const look = runOptions.inspectFinalState({ page, context: browser.getContext() });
          const late = "The page did not answer in time.";
          // A run that is already over its time gets only a moment more.
          finalState = await (signal?.aborted ? within(look, INSPECT_STOPPED_MS, late) : unlessStopped(within(look, INSPECT_LIMIT_MS, late), signal));
        } catch (err: any) {
          logger.warn(`Final-state inspection failed: ${err.message ?? err}`);
          finalState = { inspectionError: String(err.message ?? err) };
        }
      }
      // Close first: Playwright only finishes writing the video file then.
      await browser.close();
      clearTimeout(limitTimer);
    }

    // Finally: a throw while finishing up must not leave the secrets masking later runs' output.
    try {
      // A run that was stopped may still have been finishing up behind it.
      const success = error === undefined && (run?.success ?? false);
      const stepCount = run?.session.stepCount ?? 0;
      // Read at the end: overlay dismissals in the last step count too.
      const metricsSummary = await this.finalizeRun(run?.page ?? null, metrics, stepCount, pageManager?.selfHealingCount ?? 0, id);
      metrics.logCard(metricsSummary, logger);

      let tracePath: string | undefined;
      if (recorder) {
        recorder.end({
          requests: requests?.sent.length ? requests.sent : undefined,
          blockedNavigations: navigations?.stopped.length ? navigations.stopped : undefined,
          success, answer: run?.answer, data: run?.data, error,
          violation: violation ? { stage: violation.stage, message: violation.reason } : undefined,
          metrics: { ...metricsSummary },
        });
        try {
          // Absolute, so the path printed at the end can be clicked or pasted from anywhere.
          tracePath = path.resolve(recorder.write(this.options.traceDir, id, secrets));
          logger.success(`Run trace saved: ${tracePath}`);
        } catch (err: any) {
          logger.warn(`Could not write the run trace: ${err.message ?? err}`);
        }
      }

      const headline = success ? (run?.answer !== undefined ? `Done. ${run.answer}` : "Done")
        : violation ? (violation.stage === "request" && !requests?.sent.some((r) => r.decision === "approved") ? "Stopped before anything was sent" : STOPPED[violation.stage])
        : `Failed: ${error}`;
      progress.done(success, headline, `${stepCount} step${stepCount === 1 ? "" : "s"} · ${formatDuration(metricsSummary.durationMs)}${metricsSummary.costUsd === undefined ? "" : ` · ${formatCost(metricsSummary.costUsd, metricsSummary.tokensEstimated)}`}`);
      if (tracePath) progress.print(`Trace  ${tracePath}`);
      if (metricsSummary.recordingPath) progress.print(`Video  ${metricsSummary.recordingPath}`);

      telemetry?.endRun({
        success, steps: stepCount, answer: run?.answer, data: run?.data, error,
        violation: violation && { stage: violation.stage, reason: violation.reason },
        tokens: { prompt: metricsSummary.promptTokens, completion: metricsSummary.completionTokens, estimated: metricsSummary.tokensEstimated },
        costUsd: metricsSummary.costUsd,
      });

      // The caller (the CLI's --json, an MCP client) gets no secret either. finalState
      // is left as read: it is the caller's own inspection of the page.
      return {
        success,
        stepCount,
        visitedUrls: secrets.maskDeep(run?.session.visitedUrls ?? []),
        requests:    requests?.sent,
        blockedNavigations: secrets.maskDeep(navigations?.stopped),
        error:       error === undefined ? undefined : secrets.mask(error),
        violation:   violation && new SafetyViolation(violation.stage, secrets.mask(violation.reason),
          violation.url === undefined ? undefined : secrets.mask(violation.url), violation.method),
        answer:      run?.answer === undefined ? undefined : secrets.mask(run.answer),
        data:        secrets.maskDeep(run?.data),
        finalState,
        tracePath,
        trace:       recorder && secrets.maskDeep(recorder.trace),
        traceId: telemetry?.traceId,
        metrics: metricsSummary,
      };
    } finally {
      // A throw above still ends the run's span (a second call does nothing).
      telemetry?.endRun();
      deactivate();
    }
  }

  /** The policy in force: the given one or the file's, plus any allowDomains. */
  private resolvePolicy(): SafetyPolicy {
    const loaded = typeof this.policy === "object" ? checkPolicy(this.policy) : loadPolicy(this.policy);
    const extra = (this.allowDomains ?? []).map(hostOnly);
    if (!extra.length) return loaded;
    logger.info(`Also allowed for this run: ${extra.join(", ")}`);
    return { ...loaded, allowedDomains: [...loaded.allowedDomains, ...extra] };
  }

  /**
   * Waits for the video file to finalize, renames it to a clean task-based name,
   * then returns the completed MetricsSummary.
   */
  private async finalizeRun(
    videoPage: Page | null,
    metrics: MetricsTracker,
    stepCount: number,
    selfHealingCount: number,
    id: string,
  ): Promise<MetricsSummary> {
    const rawPath = this.options.recordVideo ? await videoPage?.video()?.path().catch(() => null) : null;
    const recordingPath = rawPath ? await renameRecording(rawPath, path.join(path.dirname(rawPath), `orbit_${id}.webm`)) : undefined;
    return metrics.summary(stepCount, selfHealingCount, recordingPath);
  }
}

/** A client of the caller's own gets the same time limit (LLM_TIMEOUT_MS) as the built-in ones. */
function timed(llm: LLMClient): LLMClient {
  return {
    name: llm.name,
    chat: (messages, options) => withTimeout(
      (limit) => llm.chat(messages, { ...options, signal: options?.signal ? AbortSignal.any([options.signal, limit]) : limit }),
      setting("LLM_TIMEOUT_MS"), llm.name ?? "the model", options?.signal,
    ),
  };
}

/**
 * Gives the run's recording its run id as a name. Playwright may still be
 * writing the file when the browser closes, so the rename is retried for
 * up to two seconds; if it never works, the recording keeps its own name.
 */
async function renameRecording(rawPath: string, target: string): Promise<string | undefined> {
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      fs.renameSync(rawPath, target);
      logger.success(`Screen recording saved: ${target}`);
      return target;
    } catch (err: any) {
      if (attempt === 10) {
        logger.warn(`Could not rename the recording: ${err.message}`);
        return fs.existsSync(rawPath) ? rawPath : undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

