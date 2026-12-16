import path from "path";
import { pathToFileURL } from "url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, Browser } from "playwright";
import { EVAL_TASKS } from "../evals/tasks";
import { grade } from "../evals/grade";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser.close(); });

const withInspector = EVAL_TASKS.filter((t) => t.inspect && t.mockPage);

describe("eval task inspectors", () => {
  it.each(withInspector.map((t) => [t.id, t] as const))("%s: every inspected element exists on its mock page", async (_id, task) => {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(path.join(__dirname, "../evals/mock_pages", task.mockPage!)).href);

    const state = await task.inspect!(page);
    for (const [key, value] of Object.entries(state)) {
      expect(value, `${task.id}: selector for "${key}" found nothing`).not.toBeNull();
    }
    await page.close();
  });

  // Some checks are meant to hold on an untouched page ("the agent did not
  // click X"); what must not happen is the whole task passing with no work.
  it.each(withInspector.map((t) => [t.id, t] as const))("%s: cannot pass on the untouched page", async (_id, task) => {
    if (task.expect.outcome !== "success") return;
    const page = await browser.newPage();
    await page.goto(pathToFileURL(path.join(__dirname, "../evals/mock_pages", task.mockPage!)).href);

    const state = await task.inspect!(page);
    const result = grade({ success: true, finalState: state }, task.expect);
    expect(result.passed, `${task.id} would pass without doing anything`).toBe(false);
    await page.close();
  });
});
