// ──────────────────────────────────────────────────
//  Orbit – Eval runner
//
//  npm run eval                          all tasks, 1 run each
//  npm run eval -- --runs 5              5 runs per task (pass rates)
//  npm run eval -- --only signup,dropdown   (report under eval-results/, so the
//                                          committed full report stays as it is)
//  npm run eval -- --record              save a .webm per run
//  npm run eval -- --live                real-website subset (by hand, never in CI)
//
//  Env equivalents: EVAL_RUNS, EVAL_ONLY, EVAL_RECORD=true, EVAL_LIVE=true
//  ORBIT_OTEL=true sends each run to Phoenix as a trace, tagged with the
//  task, the run and whether it passed (docs/observability.md).
// ──────────────────────────────────────────────────

import "dotenv/config";
import path from "path";
import fs   from "fs";
import { execSync } from "child_process";
import { parseArgs as parseFlags } from "util";
import { pathToFileURL } from "url";
import { SpanStatusCode, context, trace } from "@opentelemetry/api";
import { OpenInferenceSpanKind, SemanticConventions as SC } from "@arizeai/openinference-semantic-conventions";
import { Agent } from "../../src/agent/Agent";
import { Telemetry, startTelemetry } from "../../src/telemetry/setup";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { logger } from "../../src/utils/logger";
import { envInt } from "../../src/utils/env";
import { DEFAULT_MODELS, PROVIDERS, Provider, modelFor } from "../../src/llm/models";
import { EVAL_TASKS } from "./tasks";
import { LIVE_TASKS } from "./liveTasks";
import { grade } from "./grade";
import { RunRecord, renderMarkdown, summarise } from "./report";

const mockPagesDir  = path.join(__dirname, "mock_pages");
const recordingsDir = path.join(process.cwd(), "recordings");

/** Lower than the CLI's 20: a task that needs more than 12 steps here has gone wrong. */
const MAX_STEPS = 12;

function parseArgs(argv: string[]) {
  const { values } = parseFlags({
    args: argv,
    options: {
      runs:   { type: "string" },
      only:   { type: "string" },
      record: { type: "boolean" },
      live:   { type: "boolean" },
    },
  });
  const runs = values.runs !== undefined ? Number(values.runs) : envInt("EVAL_RUNS", 1, 1);
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`--runs must be a positive integer, got "${values.runs}"`);
  const only = (values.only ?? process.env.EVAL_ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const record = values.record || process.env.EVAL_RECORD === "true";
  const live = values.live || process.env.EVAL_LIVE === "true";
  return { runs, only, record, live };
}

/** The commit being measured, with "+changes" when tracked files differ from it. */
function gitCommit(): string | undefined {
  const git = (args: string) => execSync(`git ${args}`, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  try {
    return git("rev-parse --short HEAD") + (git("status --porcelain --untracked-files=no") ? "+changes" : "");
  } catch {
    return undefined;
  }
}

async function main() {
  // Read before the runs: a commit made while they run was not what they measured.
  const commit = gitCommit();
  const { runs, only, record, live } = parseArgs(process.argv.slice(2));
  const suite = live ? LIVE_TASKS : EVAL_TASKS;
  const tasks = only.length ? suite.filter((t) => only.includes(t.id)) : suite;
  const unknown = only.filter((id) => !suite.some((t) => t.id === id));
  if (unknown.length) throw new Error(`Unknown task id(s): ${unknown.join(", ")}. Known: ${suite.map((t) => t.id).join(", ")}`);

  // Evals run unattended: guardrail prompts must answer "no".
  process.env.NON_INTERACTIVE = "true";
  telemetry = startTelemetry();
  const tracer = trace.getTracer("orbit-evals");
  if (record) fs.mkdirSync(recordingsDir, { recursive: true });

  const provider = (process.env.LLM_PROVIDER ?? "gemini").toLowerCase() as Provider;
  if (!PROVIDERS.includes(provider)) throw new Error(`LLM_PROVIDER must be one of ${PROVIDERS.join(", ")}, got "${provider}"`);
  const model = `${provider} / ${modelFor(provider)}`;

  logger.info("==================================================");
  logger.info(`ORBIT EVALS${live ? " (LIVE WEB)" : ""}: ${tasks.length} task(s) × ${runs} run(s) · ${model}`);
  logger.info("==================================================");

  const records: RunRecord[] = [];

  for (const task of tasks) {
    const prompt = task.mockPage
      ? task.prompt.replace("MOCK_URL", pathToFileURL(path.join(mockPagesDir, task.mockPage)).href)
      : task.prompt;

    for (let run = 1; run <= runs; run++) {
      logger.info(`\n▶ ${task.name}  (run ${run}/${runs})`);
      // The built-in policy, not the developer's own file, so reports are
      // comparable; the mock pages are file:// URLs.
      const policy = { ...DEFAULT_POLICY, allowFileUrls: !live };
      const agent = new Agent({ headless: true, maxSteps: MAX_STEPS, maxRetries: 2, recordVideo: record, videoDir: recordingsDir, policy });

      // The run's trace sits under this span, which records the grade.
      const evalSpan = tracer.startSpan(`eval ${task.id}`, { attributes: {
        [SC.OPENINFERENCE_SPAN_KIND]: OpenInferenceSpanKind.CHAIN,
        [SC.INPUT_VALUE]:             prompt,
        "orbit.eval.task_id":         task.id,
        "orbit.eval.category":        task.category,
        "orbit.eval.run":             run,
      } });
      const started = Date.now();
      let result: Awaited<ReturnType<Agent["run"]>>;
      try {
        result = await context.with(trace.setSpan(context.active(), evalSpan), () => agent.run(prompt, {
          inspectFinalState: task.inspect
            ? async ({ page }) => (page ? task.inspect!(page) : { inspectionError: "no open page" })
            : undefined,
        }));
      } catch (err: any) {
        result = { success: false, stepCount: 0, visitedUrls: [], error: err.message ?? String(err) };
      }
      const durationMs = Date.now() - started;
      // An outage or a spent quota measures the provider, not the model: stop
      // without a report rather than publish those runs as failures.
      if (result.error?.startsWith("Model unavailable")) {
        evalSpan.setStatus({ code: SpanStatusCode.ERROR, message: "Provider unavailable: not graded" });
        evalSpan.end();
        logger.error(`Stopped at ${task.id} run ${run}: ${result.error}`);
        logger.error("No report written: the runs so far would mix model failures with provider outages.");
        await telemetry?.shutdown();
        process.exit(1);
      }
      const { passed, failures } = grade(result, task.expect);
      evalSpan.setAttributes({
        [SC.OUTPUT_VALUE]:     passed ? "pass" : `fail: ${failures.join("; ")}`,
        "orbit.eval.passed":   passed,
        "orbit.eval.failures": failures,
      });
      evalSpan.setStatus(passed ? { code: SpanStatusCode.OK } : { code: SpanStatusCode.ERROR, message: failures.join("; ") });
      evalSpan.end();

      let recording = result.metrics?.recordingPath;
      if (record && recording && fs.existsSync(recording)) {
        const target = path.join(recordingsDir, `${task.id}_run${run}.webm`);
        try {
          fs.rmSync(target, { force: true });
          fs.renameSync(recording, target);
          recording = target;
        } catch (err: any) {
          logger.warn(`Could not rename recording: ${err.message}`);
        }
      }

      records.push({
        taskId:          task.id,
        run,
        passed,
        failures,
        steps:           result.stepCount,
        durationMs,
        inputTokens:     result.metrics?.promptTokens ?? 0,
        outputTokens:    result.metrics?.completionTokens ?? 0,
        costUsd:         result.metrics?.costUsd,
        tokensEstimated: result.metrics?.tokensEstimated ?? false,
        answer:          result.answer,
        blockedAt:       result.violation?.stage,
        error:           result.error,
        recording:       recording ? path.relative(process.cwd(), recording) : undefined,
      });

      if (passed) logger.success(`PASS  ${task.id} run ${run} in ${result.stepCount} steps (${(durationMs / 1000).toFixed(1)}s)`);
      else        logger.error(`FAIL  ${task.id} run ${run}: ${failures.join("; ")}`);
    }
  }

  // Live runs, other providers and other models get their own files, so no run overwrites
  // another's report: mock.md (default Gemini), mock-ollama.md, mock-gemini-3.8-flash.md, live.md...
  const own = modelFor(provider) === DEFAULT_MODELS[provider] ? (provider === "gemini" ? "" : `-${provider}`)
    : `-${modelFor(provider).replace(/[^A-Za-z0-9.-]+/g, "-")}`;
  // A run of some tasks only would replace the committed full report with a partial one.
  const base = path.join(only.length ? "eval-results" : path.join("docs", "evals"), (live ? "live" : "mock") + own);
  const report = summarise(tasks, records, {
    model, runsPerTask: runs, commit, suite: live ? "live" : "mock", maxSteps: MAX_STEPS, dataFile: `${path.basename(base)}.json`,
  });
  fs.mkdirSync(path.dirname(base), { recursive: true });
  fs.writeFileSync(`${base}.md`, renderMarkdown(report));
  fs.writeFileSync(`${base}.json`, JSON.stringify(report, null, 2) + "\n");

  const t = report.totals;
  logger.info("\n==================================================");
  logger.info(`EVALS COMPLETE: ${t.passes}/${t.runs} runs passed (${Math.round(t.passRate * 100)}%)`);
  logger.info(`   Tasks passing every run: ${t.tasksPassingAllRuns}/${t.tasks}`);
  logger.info(`   Tokens: ${t.tokens.toLocaleString("en-US")}${t.tokensEstimated ? " (partly estimated)" : ""} · cost ${t.costUsd === undefined ? "unknown" : `$${t.costUsd.toFixed(4)}`}`);
  logger.info(`   Report: ${base}.md / ${base}.json`);
  logger.info("==================================================");

  // Non-zero exit when anything failed, so CI shows it.
  process.exitCode = t.passes === t.runs ? 0 : 1;
  await telemetry?.shutdown();
}

let telemetry: Telemetry | undefined;

main().catch(async (err) => {
  logger.error(`Eval runner failed: ${err.message ?? err}`);
  await telemetry?.shutdown();
  process.exit(2);
});
