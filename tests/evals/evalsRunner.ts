// ──────────────────────────────────────────────────
//  Orbit – Eval runner
//
//  npm run eval                          all tasks, 1 run each
//  npm run eval -- --runs 5              5 runs per task (pass rates)
//  npm run eval -- --only signup,dropdown
//  npm run eval -- --record              save a .webm per run
//
//  Env equivalents: EVAL_RUNS, EVAL_ONLY, EVAL_RECORD=true
// ──────────────────────────────────────────────────

import "dotenv/config";
import path from "path";
import fs   from "fs";
import { execSync } from "child_process";
import { pathToFileURL } from "url";
import { Agent } from "../../src/agent/Agent";
import { logger } from "../../src/utils/logger";
import { EVAL_TASKS } from "./tasks";
import { grade } from "./grade";
import { RunRecord, renderMarkdown, summarise } from "./report";

const mockPagesDir  = path.join(__dirname, "mock_pages");
const recordingsDir = path.join(process.cwd(), "recordings");

function parseArgs(argv: string[]) {
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const runs = Number(get("--runs") ?? process.env.EVAL_RUNS ?? 1);
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`--runs must be a positive integer, got ${runs}`);
  const only = (get("--only") ?? process.env.EVAL_ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const record = argv.includes("--record") || process.env.EVAL_RECORD === "true";
  return { runs, only, record };
}

function gitCommit(): string | undefined {
  try {
    return execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return undefined;
  }
}

async function main() {
  const { runs, only, record } = parseArgs(process.argv.slice(2));
  const tasks = only.length ? EVAL_TASKS.filter((t) => only.includes(t.id)) : EVAL_TASKS;
  const unknown = only.filter((id) => !EVAL_TASKS.some((t) => t.id === id));
  if (unknown.length) throw new Error(`Unknown task id(s): ${unknown.join(", ")}. Known: ${EVAL_TASKS.map((t) => t.id).join(", ")}`);

  // Evals run unattended: guardrail prompts must answer "no".
  process.env.NON_INTERACTIVE = "true";
  if (record) fs.mkdirSync(recordingsDir, { recursive: true });

  const provider = process.env.LLM_PROVIDER ?? "gemini";
  const model = provider === "gemini" ? `gemini / ${process.env.GEMINI_MODEL ?? "gemini-3.1-flash-lite"}`
    : provider === "openai" ? `openai / ${process.env.OPENAI_MODEL ?? "gpt-4o-mini"}`
    : `${provider} / ${process.env.OLLAMA_MODEL ?? "llama3.1:8b"}`;

  logger.info("==================================================");
  logger.info(`ORBIT EVALS: ${tasks.length} task(s) × ${runs} run(s) · ${model}`);
  logger.info("==================================================");

  const records: RunRecord[] = [];

  for (const task of tasks) {
    const prompt = task.prompt.replace("MOCK_URL", pathToFileURL(path.join(mockPagesDir, task.mockPage)).href);

    for (let run = 1; run <= runs; run++) {
      logger.info(`\n▶ ${task.name}  (run ${run}/${runs})`);
      const agent = new Agent({ headless: true, maxSteps: 12, maxRetries: 2, recordVideo: record, videoDir: recordingsDir });

      const started = Date.now();
      let result: Awaited<ReturnType<Agent["run"]>>;
      try {
        result = await agent.run(prompt, {
          inspectFinalState: task.inspect
            ? async ({ page }) => (page ? task.inspect!(page) : { inspectionError: "no open page" })
            : undefined,
        });
      } catch (err: any) {
        result = { success: false, stepCount: 0, visitedUrls: [], error: err.message ?? String(err) };
      }
      const durationMs = Date.now() - started;
      const { passed, failures } = grade(result, task.expect);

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
        costUsd:         parseFloat((result.metrics?.estimatedCostUsd ?? "0").replace("$", "")) || 0,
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

  const report = summarise(tasks, records, { model, runsPerTask: runs, commit: gitCommit() });
  fs.writeFileSync(path.join(process.cwd(), "evals_report.md"), renderMarkdown(report));
  fs.writeFileSync(path.join(process.cwd(), "evals_report.json"), JSON.stringify(report, null, 2) + "\n");

  const t = report.totals;
  logger.info("\n==================================================");
  logger.info(`EVALS COMPLETE: ${t.passes}/${t.runs} runs passed (${Math.round(t.passRate * 100)}%)`);
  logger.info(`   Tasks passing every run: ${t.tasksPassingAllRuns}/${t.tasks}`);
  logger.info(`   Tokens: ${t.tokens.toLocaleString("en-US")}${t.tokensEstimated ? " (partly estimated)" : ""} · cost $${t.costUsd.toFixed(4)}`);
  logger.info(`   Report: evals_report.md / evals_report.json`);
  logger.info("==================================================");

  // Non-zero exit when anything failed, so CI shows it.
  process.exitCode = t.passes === t.runs ? 0 : 1;
}

main().catch((err) => {
  logger.error(`Eval runner failed: ${err.message ?? err}`);
  process.exit(2);
});
