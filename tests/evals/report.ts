// ──────────────────────────────────────────────────
//  Orbit – Eval report
//  Aggregates repeated runs into per-task pass rates and renders the
//  Markdown and JSON reports. No I/O here, so it can be unit-tested.
// ──────────────────────────────────────────────────

import { EvalTask } from "./tasks";

/** One attempt at one task. */
export interface RunRecord {
  taskId:         string;
  run:            number;
  passed:         boolean;
  failures:       string[];
  steps:          number;
  durationMs:     number;
  inputTokens:    number;
  outputTokens:   number;
  /** Undefined when the model has no known price: unknown, not zero. */
  costUsd?:       number;
  tokensEstimated: boolean;
  answer?:        string;
  blockedAt?:     string;
  error?:         string;
  recording?:     string;
}

export interface TaskSummary {
  id:            string;
  name:          string;
  category:      EvalTask["category"];
  runs:          number;
  passes:        number;
  passRate:      number;
  meanSteps:     number;
  meanDurationMs: number;
  meanTokens:    number;
  /** Undefined when any of its runs has no known cost. */
  meanCostUsd?:  number;
  /** Distinct failure reasons, most frequent first, with counts. */
  failureReasons: { reason: string; count: number }[];
}

export interface EvalReport {
  /** Which task set ran: the local mock pages, or the live-web subset. */
  suite:        "mock" | "live";
  generatedAt:  string;
  commit?:      string;
  model:        string;
  runsPerTask:  number;
  /** The agent's step limit in these runs: a run that reaches it fails. */
  maxSteps?:    number;
  /** The JSON file this report was written next to, for the link to the raw data. */
  dataFile?:    string;
  totals: {
    runs:                number;
    passes:              number;
    passRate:            number;
    /** Tasks that passed on every run: the stricter, reliability-focused number. */
    tasksPassingAllRuns: number;
    tasks:               number;
    /** Undefined when any run has no known cost. */
    costUsd?:            number;
    tokens:              number;
    tokensEstimated:     boolean;
  };
  byCategory: Record<string, { runs: number; passes: number; passRate: number }>;
  tasks:      TaskSummary[];
  runs:       RunRecord[];
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
/** The sum of known costs, or undefined if any is unknown: a part-priced total would look like the whole. */
const knownSum = (xs: (number | undefined)[]) => (xs.some((x) => x === undefined) ? undefined : (xs as number[]).reduce((a, b) => a + b, 0));

export function summarise(
  tasks: EvalTask[],
  runs: RunRecord[],
  meta: { model: string; runsPerTask: number; commit?: string; generatedAt?: string; suite?: "mock" | "live"; maxSteps?: number; dataFile?: string },
): EvalReport {
  const taskSummaries: TaskSummary[] = tasks
    .map((task): TaskSummary | null => {
      const mine = runs.filter((r) => r.taskId === task.id);
      if (mine.length === 0) return null;
      const passes = mine.filter((r) => r.passed).length;

      const counts = new Map<string, number>();
      for (const r of mine) for (const f of r.failures) counts.set(f, (counts.get(f) ?? 0) + 1);

      return {
        id:             task.id,
        name:           task.name,
        category:       task.category,
        runs:           mine.length,
        passes,
        passRate:       passes / mine.length,
        meanSteps:      mean(mine.map((r) => r.steps)),
        meanDurationMs: mean(mine.map((r) => r.durationMs)),
        meanTokens:     mean(mine.map((r) => r.inputTokens + r.outputTokens)),
        meanCostUsd:    knownSum(mine.map((r) => r.costUsd)) === undefined ? undefined : mean(mine.map((r) => r.costUsd!)),
        failureReasons: [...counts].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
      };
    })
    .filter((t): t is TaskSummary => t !== null);

  const byCategory: EvalReport["byCategory"] = {};
  for (const t of taskSummaries) {
    const c = (byCategory[t.category] ??= { runs: 0, passes: 0, passRate: 0 });
    c.runs += t.runs;
    c.passes += t.passes;
  }
  for (const c of Object.values(byCategory)) c.passRate = c.runs ? c.passes / c.runs : 0;

  const passes = runs.filter((r) => r.passed).length;
  return {
    suite:       meta.suite ?? "mock",
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
    commit:      meta.commit,
    model:       meta.model,
    runsPerTask: meta.runsPerTask,
    maxSteps:    meta.maxSteps,
    dataFile:    meta.dataFile,
    totals: {
      runs:                runs.length,
      passes,
      passRate:            runs.length ? passes / runs.length : 0,
      tasksPassingAllRuns: taskSummaries.filter((t) => t.passes === t.runs).length,
      tasks:               taskSummaries.length,
      costUsd:             knownSum(runs.map((r) => r.costUsd)),
      tokens:              runs.reduce((s, r) => s + r.inputTokens + r.outputTokens, 0),
      tokensEstimated:     runs.some((r) => r.tokensEstimated),
    },
    byCategory,
    tasks: taskSummaries,
    runs,
  };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
/** Long model errors make the tables unreadable; the JSON report keeps them whole. */
const clip = (s: string, max = 160) => (s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s);

export function renderMarkdown(report: EvalReport): string {
  const t = report.totals;
  const est = t.tokensEstimated ? " (partly estimated)" : "";
  let md = `# Orbit Eval Report${report.suite === "live" ? " (live web)" : ""}\n\n`;
  md += `> ${report.generatedAt.replace("T", " ").substring(0, 19)} UTC · model \`${report.model}\` · `;
  md += `${report.runsPerTask} run(s) per task`;
  if (report.maxSteps) md += ` · step limit ${report.maxSteps}`;
  md += `${report.commit ? ` · commit \`${report.commit}\`` : ""}\n\n`;

  md += `## Summary\n\n`;
  md += `| | |\n| --- | --- |\n`;
  md += `| Runs passed | **${t.passes} / ${t.runs} (${pct(t.passRate)})** |\n`;
  md += `| Tasks passing every run | ${t.tasksPassingAllRuns} / ${t.tasks} |\n`;
  for (const [cat, c] of Object.entries(report.byCategory)) {
    md += `| ${cat[0].toUpperCase() + cat.slice(1)} tasks | ${c.passes} / ${c.runs} (${pct(c.passRate)}) |\n`;
  }
  md += `| Tokens${est} | ${t.tokens.toLocaleString("en-US")} |\n`;
  md += `| Cost (USD) | ${t.costUsd === undefined ? "unknown (no price for this model)" : `$${t.costUsd.toFixed(4)}`} |\n\n`;

  md += `## Per task\n\n`;
  md += `| Task | Category | Pass rate | Avg steps | Avg time | Avg tokens | Failure reasons |\n`;
  md += `| --- | --- | --- | --- | --- | --- | --- |\n`;
  for (const s of report.tasks) {
    const reasons = s.failureReasons.map((f) => `${cell(clip(f.reason))} (×${f.count})`).join("<br>");
    md += `| ${cell(s.name)} | ${s.category} | ${s.passes}/${s.runs} (${pct(s.passRate)}) | ${s.meanSteps.toFixed(1)} | `;
    md += `${(s.meanDurationMs / 1000).toFixed(1)}s | ${Math.round(s.meanTokens).toLocaleString("en-US")} | ${reasons} |\n`;
  }

  md += `\n<details><summary>Every run</summary>\n\n`;
  md += `| Task | Run | Result | Steps | Time | Answer / block |\n| --- | --- | --- | --- | --- | --- |\n`;
  for (const r of report.runs) {
    const outcome = r.answer !== undefined ? `\`${cell(r.answer)}\`` : r.blockedAt ? `blocked (${r.blockedAt})` : cell(clip(r.error ?? ""));
    md += `| ${r.taskId} | ${r.run} | ${r.passed ? "pass" : "**fail**"} | ${r.steps} | ${(r.durationMs / 1000).toFixed(1)}s | ${outcome} |\n`;
  }
  md += `\n</details>\n\n`;
  md += `Generated by \`npm run eval\`. Raw data: [${report.dataFile ?? `${report.suite}.json`}](${report.dataFile ?? `${report.suite}.json`}).\n`;
  return md;
}
