import { describe, expect, it } from "vitest";
import { RunRecord, renderMarkdown, summarise } from "../evals/report";
import { EvalTask } from "../evals/tasks";

const task = (id: string, category: EvalTask["category"] = "standard"): EvalTask =>
  ({ id, name: `Task ${id}`, category, mockPage: "x.html", prompt: "", expect: { outcome: "success" } });

const run = (taskId: string, passed: boolean, extra: Partial<RunRecord> = {}): RunRecord => ({
  taskId, run: 1, passed, failures: passed ? [] : ["wrong answer"], steps: 4, durationMs: 2000,
  inputTokens: 1000, outputTokens: 100, costUsd: 0.001, tokensEstimated: false, ...extra,
});

describe("summarise", () => {
  const tasks = [task("a"), task("b", "safety")];
  const runs = [
    run("a", true), run("a", true), run("a", false, { steps: 10 }),
    run("b", true), run("b", true), run("b", true),
  ];
  const report = summarise(tasks, runs, { model: "test", runsPerTask: 3, generatedAt: "2026-12-16T00:00:00.000Z" });

  it("computes per-task pass rates and means", () => {
    const a = report.tasks.find((t) => t.id === "a")!;
    expect(a.passes).toBe(2);
    expect(a.passRate).toBeCloseTo(2 / 3);
    expect(a.meanSteps).toBe(6);
    expect(a.failureReasons).toEqual([{ reason: "wrong answer", count: 1 }]);
  });

  it("separates the run pass rate from tasks that passed every run", () => {
    expect(report.totals.passes).toBe(5);
    expect(report.totals.runs).toBe(6);
    expect(report.totals.tasksPassingAllRuns).toBe(1);
  });

  it("groups results by category", () => {
    expect(report.byCategory.standard).toEqual({ runs: 3, passes: 2, passRate: 2 / 3 });
    expect(report.byCategory.safety.passRate).toBe(1);
  });

  it("flags token totals as estimated if any run was", () => {
    expect(report.totals.tokensEstimated).toBe(false);
    const r2 = summarise(tasks, [run("a", true, { tokensEstimated: true })], { model: "m", runsPerTask: 1 });
    expect(r2.totals.tokensEstimated).toBe(true);
  });

  it("leaves out tasks that were not run (e.g. with --only)", () => {
    const r2 = summarise(tasks, [run("a", true)], { model: "m", runsPerTask: 1 });
    expect(r2.tasks.map((t) => t.id)).toEqual(["a"]);
  });
});

describe("cost that is not known", () => {
  const unpriced = (id: string) => run(id, true, { costUsd: undefined });

  it("stays unknown instead of becoming zero", () => {
    const report = summarise([task("a")], [run("a", true), unpriced("a")], { model: "m", runsPerTask: 2 });
    expect(report.totals.costUsd).toBeUndefined();
    expect(report.tasks[0].meanCostUsd).toBeUndefined();
    const md = renderMarkdown(report);
    expect(md).toContain("| Cost (USD) | unknown");
    expect(md).not.toContain("$0.0000");
  });

  it("is a number when every run was priced, zero included", () => {
    const report = summarise([task("a")], [run("a", true), run("a", true, { costUsd: 0 })], { model: "m", runsPerTask: 2 });
    expect(report.totals.costUsd).toBeCloseTo(0.001);
    expect(renderMarkdown(report)).toContain("| Cost (USD) | $0.0010 |");
  });
});

describe("renderMarkdown", () => {
  it("shows the headline numbers and escapes table-breaking characters", () => {
    const runs = [run("a", false, { failures: ["answer \"1|2\" does not match"] }), run("a", true)];
    const md = renderMarkdown(summarise([task("a")], runs, { model: "gemini / x", runsPerTask: 2, commit: "abc123" }));

    expect(md).toContain("**1 / 2 (50%)**");
    expect(md).toContain("commit `abc123`");
    expect(md).toContain("1\\|2");
  });

  it("labels a live-web report so it is not mistaken for the mock-page one", () => {
    const md = renderMarkdown(summarise([task("a", "live")], [run("a", true)], { model: "m", runsPerTask: 1, suite: "live" }));
    const named = renderMarkdown(summarise([task("a")], [run("a", true)], { model: "m", runsPerTask: 1, maxSteps: 12, dataFile: "mock-ollama.json" }));
    expect(named).toContain("step limit 12");
    expect(named).toContain("[mock-ollama.json](mock-ollama.json)");
    expect(md.split("\n")[0]).toBe("# Orbit Eval Report (live web)");
  });
});
