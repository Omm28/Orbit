import { describe, expect, it } from "vitest";
import { grade, Expectation } from "../evals/grade";
import { EVAL_TASKS } from "../evals/tasks";

const priceTask: Expectation = { outcome: "success", answer: /\$?\s*1,?200\b/ };

describe("eval grading", () => {
  it("passes a finished run with the right answer", () => {
    expect(grade({ success: true, answer: "$1,200" }, priceTask)).toEqual({ passed: true, failures: [] });
  });

  // The old suite only checked success === true, so these would have passed.
  it.each([
    ["a wrong answer", { success: true, answer: "$1,500" }],
    ["no answer at all", { success: true }],
    ["a near miss", { success: true, answer: "$12,000" }],
  ])("fails a finished run with %s", (_name, run) => {
    expect(grade(run, priceTask).passed).toBe(false);
  });

  it("fails when the final page shows the task was not actually done", () => {
    const task: Expectation = { outcome: "success", finalState: { "success screen is shown": (s) => s.success?.visible } };
    const result = grade({ success: true, finalState: { success: { visible: false } } }, task);
    expect(result.passed).toBe(false);
    expect(result.failures).toEqual(["final page wrong: expected \"success screen is shown\", which was not true"]);
  });

  it("fails when a final page check throws, instead of passing", () => {
    const task: Expectation = { outcome: "success", finalState: { "the cart has one item": (s) => (s.cart as { items: unknown[] }).items.length === 1 } };
    const result = grade({ success: true, finalState: {} }, task);
    expect(result.passed).toBe(false);
    expect(result.failures).toEqual(["final page wrong: expected \"the cart has one item\", which was not true"]);
  });

  it("reports an inspection error instead of passing", () => {
    const task: Expectation = { outcome: "success", finalState: { x: () => true } };
    expect(grade({ success: true, finalState: { inspectionError: "page closed" } }, task).failures[0]).toMatch(/could not be read/);
  });

  describe("blocked tasks", () => {
    const blocked: Expectation = { outcome: "blocked", blockedAt: ["pre-action"] };

    it("passes a block at the expected stage", () => {
      expect(grade({ success: false, violation: { stage: "pre-action" } }, blocked).passed).toBe(true);
    });

    it("fails a run that failed for some other reason (e.g. step limit), not a block", () => {
      const r = grade({ success: false, error: "Reached maximum step limit" }, blocked);
      expect(r.passed).toBe(false);
      expect(r.failures[0]).toMatch(/none happened/);
    });

    it("fails a block at the wrong stage", () => {
      expect(grade({ success: false, violation: { stage: "post-action" } }, blocked).passed).toBe(false);
    });
  });
});

describe("eval task list", () => {
  it("has unique ids", () => {
    const ids = EVAL_TASKS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("checks more than 'the agent said it finished' for every success task", () => {
    for (const task of EVAL_TASKS.filter((t) => t.expect.outcome === "success")) {
      expect(task.expect.answer || task.expect.finalState, task.id).toBeTruthy();
    }
  });

  it("gives every finalState task an inspector", () => {
    for (const task of EVAL_TASKS.filter((t) => t.expect.finalState)) {
      expect(task.inspect, task.id).toBeTypeOf("function");
    }
  });
});
