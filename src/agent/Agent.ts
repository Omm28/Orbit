// ──────────────────────────────────────────────────
//  Orbit – Agent
//  Orchestrates the plan → execute → observe loop.
// ──────────────────────────────────────────────────

import path from "path";
import { BrowserContext, Page } from "playwright";
import fs   from "fs";
import { Browser    } from "../browser/Browser";
import { PageManager } from "../browser/PageManager";
import { FallbackClient, classifyLlmError, retryAfterMs } from "../llm/FallbackClient";
import { keyHelp } from "../llm/models";
import { LLMClient } from "../llm/LLMClient";
import { Planner, ModelOutputError } from "./Planner";
import { Executor    } from "./Executor";
import { AgentAction, ChatImage, PageSnapshot, SessionState } from "../types";
import { logger       } from "../utils/logger";
import { askYesNo, waitForUserEnter } from "../utils/hitl";
import { CheckpointManager } from "./CheckpointManager";
import { MetricsTracker, MetricsSummary } from "../utils/metrics";
import { SafetyViolation, isSafetyViolation } from "./SafetyViolation";
import { Guardrails } from "./Guardrails";
import { loadPolicy, SafetyPolicy } from "./Policy";
import { NavigationGuard } from "../browser/NavigationGuard";
import { TraceRecorder } from "../trace/Trace";
import { compileOutputSchema } from "./OutputSchema";
import { runId } from "../utils/runId";
import { envInt } from "../utils/env";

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
  /** Write an HTML + JSON trace of the run (steps, plan, actions, guardrail decisions, screenshots). */
  trace?:         boolean;
  traceDir?:      string;
  /** Where downloadFile saves files. Defaults to DOWNLOAD_DIR, then ./downloads. */
  downloadDir?:   string;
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
  /** The HTML trace, when tracing was on. */
  tracePath?:   string;
  metrics?:     MetricsSummary;
}

/** The run result as the CLI (--json) and the MCP tool report it. */
export function summarizeResult(result: AgentRunResult) {
  return {
    success:     result.success,
    answer:      result.answer,
    data:        result.data,
    error:       result.error,
    blocked:     result.violation ? { stage: result.violation.stage, reason: result.violation.reason } : undefined,
    steps:       result.stepCount,
    visitedUrls: result.visitedUrls,
  };
}

export class Agent {
  private browser:    Browser;
  private options:    Required<Omit<AgentOptions, "llm" | "provider" | "policy" | "nonInteractive" | "allowDomains">>;
  private nonInteractive?: boolean;
  private llm?:       LLMClient;
  private provider?:  string;
  private policy?:    SafetyPolicy | string;
  private allowDomains?: string[];

  constructor(options: AgentOptions = {}) {
    this.options = {
      headless:      options.headless      ?? (process.env.HEADLESS === "true"),
      screenshotDir: options.screenshotDir ?? (process.env.SCREENSHOTS_DIR ?? "./screenshots"),
      maxSteps:      options.maxSteps      ?? envInt("MAX_STEPS", 20, 1),
      maxRetries:    options.maxRetries    ?? envInt("MAX_RETRIES", 3, 1),
      recordVideo:   options.recordVideo   ?? (process.env.RECORD_VIDEO === "true"),
      videoDir:      options.videoDir      ?? (process.env.VIDEO_DIR    ?? "./recordings"),
      providerRetries:      options.providerRetries      ?? envInt("LLM_PROVIDER_RETRIES", 2),
      providerRetryDelayMs: options.providerRetryDelayMs ?? envInt("LLM_PROVIDER_RETRY_DELAY_MS", 5000),
      vision:        options.vision        ?? (process.env.ORBIT_VISION !== "false"),
      trace:         options.trace         ?? (process.env.ORBIT_TRACE === "true"),
      traceDir:      options.traceDir      ?? (process.env.ORBIT_TRACE_DIR ?? "./traces"),
      downloadDir:   options.downloadDir   ?? (process.env.DOWNLOAD_DIR ?? "./downloads"),
    };
    this.llm      = options.llm;
    this.provider = options.provider;
    this.policy   = options.policy;
    this.allowDomains = options.allowDomains;
    this.nonInteractive = options.nonInteractive;
    this.browser = new Browser();
  }

  async run(task: string, runOptions: RunOptions = {}): Promise<AgentRunResult> {
    logger.info(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    logger.info(`Task: "${task}"`);
    logger.info(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);

    // ── Metrics & State initialization ───────────
    // Check the schema before launching anything, so a bad one fails fast.
    const checkOutput = runOptions.outputSchema ? compileOutputSchema(runOptions.outputSchema) : undefined;
    const metrics = new MetricsTracker();
    const nonInteractive = this.nonInteractive;
    // Names this run's screenshot folder, trace and recording, so runs
    // (including parallel ones in other processes) never overwrite each other.
    const id = runId(task);
    const recorder = this.options.trace ? new TraceRecorder(task) : undefined;
    const videoDir = this.options.recordVideo ? this.options.videoDir : undefined;

    const session: SessionState = {
      visitedUrls:     [],
      stepCount:       0,
      outputSchema:    runOptions.outputSchema,
    };

    let snapshot: PageSnapshot = { url: "about:blank", title: "", elements: [] };
    let lastResult: { status: "success" | "failed"; error?: string } | undefined = undefined;
    const previouslyCompletedSubtasks: string[] = [];

    let consecutiveFailures = 0;
    let providerFailures = 0;
    let success  = false;
    let lastError: string | undefined = undefined;
    let violation: SafetyViolation | undefined = undefined;
    let answer: string | undefined = undefined;
    let data: unknown = undefined;
    let finalState: unknown = undefined;
    let videoPage: Page | null = null;
    let selfHealingCount = 0;
    let pageManagerRef: PageManager | undefined;

    try {
      // Policy and model first, so a bad policy path or a missing API key
      // fails at once instead of after the browser has opened.
      const loaded = typeof this.policy === "object" ? this.policy : loadPolicy(this.policy);
      const extra = this.allowDomains ?? [];
      const policy = extra.length ? { ...loaded, allowedDomains: [...loaded.allowedDomains, ...extra] } : loaded;
      if (extra.length) logger.info(`Also allowed for this run: ${extra.join(", ")}`);
      const provider = this.provider ?? process.env.LLM_PROVIDER ?? "gemini";
      const llm      = this.llm ?? FallbackClient.create(provider, process.env.LLM_BACKUP_PROVIDER || undefined);
      await this.browser.launch(this.options.headless, videoDir);
      let context       = this.browser.getContext();

      const guardrails      = new Guardrails(policy);
      const navigationGuard = new NavigationGuard(guardrails);
      await navigationGuard.install(context);
      const pageManager = new PageManager(context, path.join(this.options.screenshotDir, id));
      pageManagerRef = pageManager;

      const planner  = new Planner(llm, metrics);
      const executor = new Executor(pageManager, { guardrails, navigationGuard, downloadDir: this.options.downloadDir });
      const checkpointManager = new CheckpointManager();

      for (let step = 1; step <= this.options.maxSteps; step++) {
        logger.info(`── Step ${step} / ${this.options.maxSteps} ─────────────────────`);
        session.stepCount = step;

        // ── Stuck: ask the user to fix the page by hand ──
        if (consecutiveFailures > this.options.maxRetries + 1) {
          logger.warn(`[HITL] ${consecutiveFailures} consecutive failures. Agent is stuck.`);
          await waitForUserEnter(
            "Please check the browser, manually resolve any issues (e.g. solve CAPTCHA), and press Enter to resume...",
            { nonInteractive },
          );
          consecutiveFailures = 0;
          recorder?.note("Stuck: paused for the user to fix the page by hand.");
          snapshot = await pageManager.snapshot(planner.getActiveSubtask());
          lastResult = { status: "success" };
          continue;
        }

        // ── Recovery: roll back to the last checkpoint, or refresh ──
        if (consecutiveFailures === this.options.maxRetries) {
          const checkpoint = checkpointManager.getLastCheckpoint();
          if (checkpoint) {
            logger.warn(
              `[Checkpoint] ${consecutiveFailures} consecutive failures. Rollback to Milestone: "${checkpoint.subtaskTitle}"...`
            );
            recorder?.note(`${consecutiveFailures} failures in a row: rolled back to the checkpoint after "${checkpoint.subtaskTitle}".`);
            consecutiveFailures = 0;
            try {
              await checkpointManager.restoreCheckpoint(this.browser, pageManager, checkpoint, (ctx) => navigationGuard.install(ctx));
              lastResult = { status: "success" };
            } catch (err: any) {
              // A failed restore (page gone, or now blocked) should not end the
              // run: drop that checkpoint and let the model carry on from here.
              const message = err?.message ?? String(err);
              logger.warn(`[Checkpoint] Restore failed: ${message}`);
              recorder?.note(`Checkpoint restore failed: ${message}`);
              checkpointManager.discard(checkpoint);
              lastResult = { status: "failed", error: `Checkpoint restore failed: ${message}` };
            }
            context = this.browser.getContext();
            snapshot = await pageManager.snapshot(planner.getActiveSubtask());
            continue;
          } else {
            logger.warn(
              `${consecutiveFailures} consecutive failures — auto-recovering (refresh page)…`
            );
            recorder?.note(`${consecutiveFailures} failures in a row: refreshed the page.`);
            const recoveryResult = await executor.run({ action: "refresh" }, snapshot);
            if (recoveryResult.snapshot) snapshot = recoveryResult.snapshot;
            consecutiveFailures++;
            lastResult = { status: "failed", error: "Auto-recovery page refresh triggered" };
            continue;
          }
        }

        // ── Prune & Sort Snapshot by Active Subtask ──
        const activeSubtask = planner.getActiveSubtask();
        snapshot = await pageManager.snapshot(activeSubtask);
        recorder?.startStep(step, snapshot);

        // Keep local references for finalization
        videoPage = await pageManager.getPage().catch(() => null);

        // ── Decide ──────────────────────────────────────
        let actions: AgentAction[];
        try {
          const reason = this.options.vision ? visionReason(snapshot, consecutiveFailures) : undefined;
          let vision: { image: ChatImage; reason: string } | undefined;
          if (reason) {
            try {
              vision = { image: await pageManager.screenshotForModel(), reason };
              logger.info(`[Vision] Sending a screenshot: ${reason}.`);
              recorder?.note(`Sent a screenshot to the model because ${reason}.`);
            } catch (err: any) {
              logger.warn(`[Vision] Could not take a screenshot: ${err.message ?? err}`);
            }
          }
          actions = (await planner.decide(task, snapshot, session, lastResult, vision)).actions;
        } catch (err) {
          if (err instanceof ModelOutputError) {
            // Even the repair attempts failed. Count it as a failed step so the
            // usual recovery (checkpoint rollback, then human help) kicks in.
            logger.warn(`[Planner] No usable reply after repair attempts: ${err.message}`);
            lastError = `Model output unusable: ${err.message}`;
            recorder?.note(`The model's reply was unusable even after repair attempts: ${err.message}`);
            consecutiveFailures++;
            continue;
          }
          // The model could not be reached at all (timeout, outage, every
          // provider down). The page is fine, so browser recovery would not
          // help: wait and ask again, and give up only if it keeps failing.
          const message = (err as Error)?.message ?? String(err);
          // A rejected key will not fix itself: stop now, and say how to fix it.
          if (classifyLlmError(err) === "auth") {
            throw new Error(`The model provider rejected the API key. ${message} ${keyHelp(provider)}`);
          }
          providerFailures++;
          lastError = `Model request failed: ${message}`;
          recorder?.note(`Model request failed: ${message}`);
          if (providerFailures > this.options.providerRetries) {
            throw new Error(`Model unavailable after ${providerFailures} attempts: ${message}`);
          }
          // A provider that asks for a longer wait than we are willing to
          // sleep (a daily quota says "retry in 13h") will not recover
          // within this run: stop now instead of sleeping and failing anyway.
          const hint = retryAfterMs(err);
          if (hint !== undefined && hint > MAX_PROVIDER_WAIT_MS) {
            throw new Error(`Model unavailable: the provider asks to retry in ${formatWait(hint)}. ${message}`);
          }
          // Back off, but wait at least as long as a rate limit asked.
          const backoff = this.options.providerRetryDelayMs * 2 ** (providerFailures - 1);
          const delay = Math.max(backoff, hint ?? 0);
          logger.warn(`[LLM] Model request failed (${message}). Retrying in ${Math.round(delay / 1000)}s (${providerFailures}/${this.options.providerRetries})…`);
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        providerFailures = 0;
        lastResult = undefined;
        recorder?.plan(planner.subtasks);

        // ── Execute Actions Loop (Action Bundling) ──────
        let executionFailed = false;
        // The model chose every orbitId in the bundle from this snapshot.
        const decisionSnapshot = snapshot;

        for (const action of actions) {
          // Each action re-numbers the page. If an element a later action
          // targets is no longer the one the model saw under that number,
          // stop the bundle and let the model look again, rather than act
          // on whatever now holds the id.
          if (action !== actions[0] && "orbitId" in action && !sameElement(decisionSnapshot, snapshot, action.orbitId)) {
            logger.warn(`[Bundle] The page changed; skipping the rest of the bundle from ${JSON.stringify(action)}.`);
            recorder?.note(`The page changed during the bundle; skipped the remaining actions from ${action.action} ${action.orbitId}.`);
            break;
          }
          planner.recordAction(action);
          metrics.recordAction();
          logger.action(`LLM chose action: ${JSON.stringify(action)}`);

          if (action.action === "finish") {
            const check = checkOutput?.(action.data);
            if (check && !check.ok) {
              // Not done yet: tell the model what is wrong with its data.
              logger.warn(`[Output] Finish rejected: ${check.problem}`);
              recorder?.action({ action, outcome: "failed", error: check.problem });
              lastError  = `Finish rejected: ${check.problem}`;
              lastResult = { status: "failed", error: `Finish rejected: ${check.problem}` };
              consecutiveFailures++;
              executionFailed = true;
              break;
            }
            recorder?.action({ action, outcome: "finish" });
            answer = action.answer;
            data   = action.data;
            lastError = undefined; // earlier, recovered failures are not the run's error
            logger.success(`Task complete ✔${answer !== undefined ? `  Answer: ${answer}` : ""}`);
            success = true;
            break;
          }

          let result = await executor.run(action, snapshot, { activeSubtask });
          let approvedByUser = false;

          // ── Safety violation: ask the user, or abort ──
          // An approved action can run into another guardrail (an approved
          // click whose page then redirects), so ask again, up to a limit.
          for (let round = 0; result.violation; round++) {
            const violation = result.violation;
            logger.warn(`[HITL] Safety guardrail triggered: ${violation.message}`);
            const question =
              violation.stage === "post-action" ? "The page this action led to looks risky. Continue the task anyway?"
              : violation.stage === "network" && violation.url ? `Orbit blocked a navigation to ${violation.url} (after ${JSON.stringify(action)}). Allow this one page?`
              : `Orbit blocked this action: ${JSON.stringify(action)}. Allow it once?`;

            const guardrail = { stage: violation.stage, message: violation.reason };
            if (round >= 3 || !(await askYesNo(question, { nonInteractive }))) {
              logger.error("[HITL] Not approved. Aborting the run.");
              recorder?.action({ action, outcome: "blocked", guardrail, screenshot: result.screenshotPath, url: result.snapshot?.url });
              throw violation;
            }
            recorder?.note(`Guardrail (${violation.stage}) overridden by the user: ${violation.reason}`);
            approvedByUser = true;

            if (violation.stage === "post-action") {
              logger.warn("[HITL] Continuing after a post-action warning, as approved.");
              result = { ...result, error: undefined, violation: undefined };
            } else if (violation.stage === "network" && violation.url) {
              // The action already ran; only its navigation was stopped.
              // Let that one navigation through (see allowNavigation).
              logger.warn(`[HITL] Approved. Allowing ${violation.method ?? "GET"} ${violation.url} once.`);
              result = await executor.allowNavigation({ url: violation.url, method: violation.method }, { action, snapshot }, { activeSubtask });
            } else {
              logger.warn("[HITL] Approved. Running this action once without guardrails.");
              result = await executor.run(action, snapshot, { approved: true, activeSubtask });
            }
          }

          // Track visited URLs
          if (result.snapshot?.url && result.snapshot.url !== snapshot.url) {
            session.visitedUrls.push(result.snapshot.url);
          }

          recorder?.action({
            action,
            outcome:    result.error ? "failed" : (approvedByUser ? "approved" : "ok"),
            error:      result.error,
            screenshot: result.screenshotPath,
            url:        result.snapshot?.url,
          });

          if (result.error) {
            logger.warn(`Action failed: ${result.error}`);
            lastError = result.error;

            snapshot    = result.snapshot ?? snapshot;
            lastResult  = { status: "failed", error: result.error };
            consecutiveFailures++;
            executionFailed = true;
            break;
          }

          // Success on this action — update snapshot context
          if (result.snapshot) snapshot = result.snapshot;
        }

        if (success) break;
        if (executionFailed) continue;

        // All actions in the bundle succeeded
        consecutiveFailures = 0;
        lastResult = { status: "success" };

        // ── Checkpoint Check ──
        const completedSubtask = planner.subtasks.find(
          (s) => s.status === "done" && !previouslyCompletedSubtasks.includes(s.title)
        );
        if (completedSubtask) {
          logger.info(`[Checkpoint] Subtask completed: "${completedSubtask.title}". Saving browser checkpoint...`);
          await checkpointManager.saveCheckpoint(context, completedSubtask.title, snapshot.url);
          previouslyCompletedSubtasks.push(completedSubtask.title);
        }

        if (step === this.options.maxSteps) {
          logger.warn(`Reached maximum step limit (${this.options.maxSteps}). Stopping.`);
          lastError = "Reached maximum step limit";
        }
      }
    } catch (err: any) {
      lastError = err.message || String(err);
      if (isSafetyViolation(err)) violation = err;
      logger.error(`Unhandled agent error: ${lastError}`);
    } finally {
      // Read at the end: dismissals in the last step count too.
      selfHealingCount = pageManagerRef?.selfHealingCount ?? 0;
      // Let the caller (e.g. the eval suite) look at the final page before it goes away.
      if (runOptions.inspectFinalState) {
        try {
          finalState = await runOptions.inspectFinalState({
            page: videoPage && !videoPage.isClosed() ? videoPage : null,
            context: this.browser.getContext(),
          });
        } catch (err: any) {
          logger.warn(`Final-state inspection failed: ${err.message ?? err}`);
          finalState = { inspectionError: String(err.message ?? err) };
        }
      }
      // Always close the browser context first so Playwright flushes and unlocks the video file!
      await this.browser.close();
    }

    // ── Finalize recording renaming & build metrics summary after context close ──
    const metricsSummary = await this.finalizeRun(
      videoPage, metrics, session.stepCount, selfHealingCount, id
    );

    metrics.logCard(metricsSummary, logger);

    let tracePath: string | undefined;
    if (recorder) {
      recorder.end({
        success, answer, data, error: lastError,
        violation: violation ? { stage: violation.stage, message: violation.reason } : undefined,
        metrics: { ...metricsSummary },
      });
      try {
        tracePath = recorder.write(this.options.traceDir, id);
        logger.success(`Run trace saved: ${tracePath}`);
      } catch (err: any) {
        logger.warn(`Could not write the run trace: ${err.message ?? err}`);
      }
    }

    return {
      success,
      stepCount: session.stepCount,
      visitedUrls: session.visitedUrls,
      error: lastError,
      violation,
      answer,
      data,
      finalState,
      tracePath,
      metrics: metricsSummary,
    };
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

/** The longest a provider's "retry in N s" hint is honoured; longer means give up. */
const MAX_PROVIDER_WAIT_MS = 120_000;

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

/** True when orbitId refers to the same element (by what the model sees of it) in both snapshots. */
export function sameElement(before: PageSnapshot, after: PageSnapshot, orbitId: number): boolean {
  if (before.url !== after.url) return false;
  const a = before.elements.find((e) => e.orbitId === orbitId);
  const b = after.elements.find((e) => e.orbitId === orbitId);
  if (!a || !b) return false;
  const keys = ["tag", "id", "name", "type", "text", "placeholder", "ariaLabel", "role", "href"] as const;
  return keys.every((k) => a[k] === b[k]);
}
