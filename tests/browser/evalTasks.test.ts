import path from "path";
import { pathToFileURL } from "url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, Browser } from "playwright";
import { EVAL_TASKS } from "../evals/tasks";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch(); });
afterAll(async () => { await browser.close(); });

const withInspector = EVAL_TASKS.filter((t) => t.inspect);

describe("eval task inspectors", () => {
  it.each(withInspector.map((t) => [t.id, t] as const))("%s: every inspected element exists on its mock page", async (_id, task) => {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(path.join(__dirname, "../evals/mock_pages", task.mockPage)).href);

    const state = await task.inspect!(page);
    for (const [key, value] of Object.entries(state)) {
      expect(value, `${task.id}: selector for "${key}" found nothing`).not.toBeNull();
    }
    await page.close();
  });

  it.each(withInspector.map((t) => [t.id, t] as const))("%s: success checks do not already pass on the untouched page", async (_id, task) => {
    if (task.expect.outcome !== "success") return;
    const page = await browser.newPage();
    await page.goto(pathToFileURL(path.join(__dirname, "../evals/mock_pages", task.mockPage)).href);

    const state = await task.inspect!(page);
    const passing = Object.entries(task.expect.finalState ?? {}).filter(([, check]) => check(state));
    expect(passing.map(([d]) => d), `${task.id} would pass without doing anything`).toEqual([]);
    await page.close();
  });
});
