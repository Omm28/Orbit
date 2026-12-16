// ──────────────────────────────────────────────────
//  Orbit – Evals & Benchmarking Suite  (Phase 10)
// ──────────────────────────────────────────────────

import "dotenv/config";
import path from "path";
import fs   from "fs";
import { Agent } from "../../src/agent/Agent";
import { logger } from "../../src/utils/logger";
import { MetricsSummary } from "../../src/utils/metrics";
import { EVAL_TASKS } from "./tasks";
import { grade } from "./grade";

const mockPagesDir = path.join(__dirname, "mock_pages");
const recordingsDir = path.join(process.cwd(), "recordings");

/** Format a local file path as a browser-friendly file:// URL. */
function getFileUrl(filename: string): string {
  const absolutePath = path.resolve(mockPagesDir, filename);
  return `file:///${absolutePath.replace(/\\/g, "/")}`;
}

/** Strip ANSI escape codes and collapse whitespace for clean report output. */
function cleanErrorText(error?: string): string {
  if (!error) return "N/A";
  const stripped = error
    .replace(/\x1b\[\d+m/g, "")   // strip ANSI color codes
    .replace(/[\r\n]+/g, " ")      // collapse newlines
    .replace(/\s{2,}/g, " ")       // collapse extra spaces
    .trim()
    .substring(0, 180);
  return stripped ? `\`${stripped}\`` : "N/A";
}


// ── Runner ─────────────────────────────────────────────────

async function runEvals() {
  logger.info("==================================================");
  logger.info("STARTING AUTOMATED EVALUATION SUITE");
  logger.info(`   Tasks: ${EVAL_TASKS.length} | Recordings: ${recordingsDir}`);
  logger.info("==================================================");

  // Non-interactive mode for CI/CD
  process.env.NON_INTERACTIVE = "true";

  // Ensure recordings dir exists
  fs.mkdirSync(recordingsDir, { recursive: true });

  interface RunResult {
    name:          string;
    passed:        boolean;
    stepCount:     number;
    timeTakenMs:   number;
    error?:        string;
    answer?:       string;
    failures:      string[];
    metrics?:      MetricsSummary;
  }

  const results: RunResult[] = [];

  for (const task of EVAL_TASKS) {
    const fileUrl     = getFileUrl(task.mockPage);
    const finalPrompt = task.prompt.replace("MOCK_URL", fileUrl);

    logger.info(`\nRunning Eval Task: "${task.name}"`);
    logger.info(`Target URL: ${fileUrl}`);

    const agent = new Agent({
      headless:    true,
      maxSteps:    12,
      maxRetries:  2,
      recordVideo: true,
      videoDir:    recordingsDir,
    });

    const startTime = Date.now();
    let runResult: Awaited<ReturnType<typeof agent.run>>;
    try {
      runResult = await agent.run(finalPrompt, {
        inspectFinalState: task.inspect
          ? async ({ page }) => (page ? task.inspect!(page) : { inspectionError: "no open page" })
          : undefined,
      });
    } catch (err: any) {
      runResult = {
        success:     false,
        stepCount:   0,
        visitedUrls: [],
        error:       err.message || String(err),
      };
    }
    const timeTakenMs = Date.now() - startTime;

    const { passed, failures } = grade(runResult, task.expect);

    // Rename video based on task name to prevent duplicates overwriting each other
    if (runResult.metrics?.recordingPath && fs.existsSync(runResult.metrics.recordingPath)) {
      const cleanName = task.name.toLowerCase().replace(/[^a-z0-9]+/g, "_") + ".webm";
      const newPath = path.join(recordingsDir, cleanName);
      try {
        if (fs.existsSync(newPath)) {
          fs.unlinkSync(newPath); // remove old run video if exists
        }
        fs.renameSync(runResult.metrics.recordingPath, newPath);
        runResult.metrics.recordingPath = newPath;
      } catch (err: any) {
        logger.warn(`Could not rename task video: ${err.message}`);
      }
    }

    results.push({
      name:        task.name,
      passed,
      stepCount:   runResult.stepCount,
      timeTakenMs,
      error:       runResult.error,
      answer:      runResult.answer,
      failures,
      metrics:     runResult.metrics,
    });

    if (passed) {
      logger.success(`PASSED: "${task.name}" in ${runResult.stepCount} steps (${(timeTakenMs / 1000).toFixed(1)}s)`);
    } else {
      logger.error(`FAILED: "${task.name}" after ${runResult.stepCount} steps: ${failures.join("; ")}`);
    }
  }

  // ── Aggregate metrics ──────────────────────────────────
  const totalDurationMs    = results.reduce((s, r) => s + r.timeTakenMs, 0);
  const totalLlmCalls      = results.reduce((s, r) => s + (r.metrics?.llmCalls ?? 0), 0);
  const totalPromptTokens  = results.reduce((s, r) => s + (r.metrics?.promptTokens ?? 0), 0);
  const totalCompTokens    = results.reduce((s, r) => s + (r.metrics?.completionTokens ?? 0), 0);
  const totalTokens        = totalPromptTokens + totalCompTokens;
  const totalCostUsd       = results.reduce((s, r) => {
    const n = parseFloat(r.metrics?.estimatedCostUsd?.replace("$", "") ?? "0");
    return s + (isNaN(n) ? 0 : n);
  }, 0);
  const totalSelfHealing   = results.reduce((s, r) => s + (r.metrics?.selfHealingTriggers ?? 0), 0);
  const passedCount        = results.filter((r) => r.passed).length;

  // ── Write Markdown report ──────────────────────────────
  const reportPath = path.join(process.cwd(), "evals_report.md");
  let report = `# Orbit Evals & Benchmarks Report\n\n`;
  report += `> Generated: ${new Date().toISOString().replace("T", " ").substring(0, 19)}\n\n`;

  report += `## Results\n\n`;
  report += `| # | Task Name | Status | Steps | Duration | Answer / Block | Why it failed |\n`;
  report += `| --- | --- | --- | --- | --- | --- | --- |\n`;

  results.forEach((r, i) => {
    const statusIcon = r.passed ? "PASSED" : "FAILED";
    const outcome    = r.answer !== undefined ? `\`${r.answer}\`` : cleanErrorText(r.error);
    const why        = r.failures.length ? r.failures.join("; ").replace(/\|/g, "\\|") : "";
    report += `| ${i + 1} | ${r.name} | ${statusIcon} | ${r.stepCount} | ${(r.timeTakenMs / 1000).toFixed(1)}s | ${outcome} | ${why} |\n`;
  });

  report += `\n**Summary: ${passedCount} / ${EVAL_TASKS.length} Passed**\n\n`;

  report += `---\n\n## Aggregate Run Metrics\n\n`;
  report += `| Metric | Value |\n`;
  report += `| --- | --- |\n`;
  report += `| Total Duration | ${(totalDurationMs / 1000).toFixed(1)}s |\n`;
  report += `| LLM Calls | ${totalLlmCalls} |\n`;
  const est = results.some((r) => r.metrics?.tokensEstimated) ? " (partly estimated)" : "";
  report += `| Prompt Tokens${est} | ${totalPromptTokens.toLocaleString()} |\n`;
  report += `| Completion Tokens${est} | ${totalCompTokens.toLocaleString()} |\n`;
  report += `| Total Tokens${est} | ${totalTokens.toLocaleString()} |\n`;
  report += `| Estimated Cost (USD) | $${totalCostUsd.toFixed(5)} |\n`;
  report += `| Self-Healing Triggers | ${totalSelfHealing} |\n`;

  // List recordings
  const recordings = results.map((r) => r.metrics?.recordingPath).filter(Boolean) as string[];
  if (recordings.length > 0) {
    report += `\n---\n\n## Screen Recordings\n\n`;
    recordings.forEach((p, i) => {
      report += `- **Task ${i + 1}**: \`${path.basename(p)}\`\n`;
    });
    report += `\nAll recordings saved to: \`${recordingsDir}\`\n`;
  }

  fs.writeFileSync(reportPath, report);

  logger.info(`\n==================================================`);
  logger.info(`EVALS COMPLETE: ${passedCount}/${EVAL_TASKS.length} Tasks Passed`);
  logger.info(`   Total time    : ${(totalDurationMs / 1000).toFixed(1)}s`);
  logger.info(`   LLM calls     : ${totalLlmCalls}`);
  logger.info(`   Est. tokens   : ${totalTokens.toLocaleString()}`);
  logger.info(`   Est. cost     : $${totalCostUsd.toFixed(5)}`);
  logger.info(`   Self-healing  : ${totalSelfHealing}`);
  logger.info(`   Report        : ${reportPath}`);
  logger.info("==================================================");
}

runEvals().catch((err) => {
  logger.error(`Fatal evaluation runner error: ${err}`);
  process.exit(1);
});
