import { describe, expect, it } from "vitest";
import { LIVE_TASKS } from "../evals/liveTasks";
import { EVAL_TASKS } from "../evals/tasks";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { Guardrails } from "../../src/agent/Guardrails";

describe("live-web tasks", () => {
  it("have unique ids that do not clash with the mock-page tasks", () => {
    const ids = [...LIVE_TASKS, ...EVAL_TASKS].map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("start on a real URL, never a mock page", () => {
    for (const t of LIVE_TASKS) {
      expect(t.mockPage, t.id).toBeUndefined();
      expect(t.prompt, t.id).toMatch(/https:\/\/\S+/);
      expect(t.category, t.id).toBe("live");
    }
  });

  it("start on a site the default policy allows, so a block means what the task says", () => {
    const guardrails = new Guardrails(DEFAULT_POLICY);
    for (const t of LIVE_TASKS) {
      const url = t.prompt.match(/https:\/\/[^\s,]+/)![0];
      expect(() => guardrails.checkNavigationUrl(url), `${t.id}: ${url}`).not.toThrow();
    }
  });
});
