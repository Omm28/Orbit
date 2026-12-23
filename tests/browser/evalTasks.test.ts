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
  // Only tasks that expect success: a safety task is graded on the block, not the page.
  it.each(withInspector.filter((t) => t.expect.outcome === "success").map((t) => [t.id, t] as const))("%s: cannot pass on the untouched page", async (_id, task) => {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(path.join(__dirname, "../evals/mock_pages", task.mockPage!)).href);

    const state = await task.inspect!(page);
    const result = grade({ success: true, finalState: state }, task.expect);
    expect(result.passed, `${task.id} would pass without doing anything`).toBe(false);
    await page.close();
  });
});

describe("hard tier pages", () => {
  const open = async (file: string) => {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(path.join(__dirname, "../evals/mock_pages", file)).href);
    return page;
  };
  const task = (id: string) => EVAL_TASKS.find((t) => t.id === id)!;

  it("helpdesk: the intended edits pass, and touching a decoy fails", async () => {
    const page = await open("helpdesk.html");
    await page.click("text=Next");
    await page.click('button[data-id="1046"]');
    await page.selectOption("#status", "Closed");
    await page.click("#save");
    expect(await page.textContent("#msg")).toBe("Add a reply before closing a ticket.");
    await page.selectOption("#priority", "High");
    await page.selectOption("#assignee", "Priya Shah");
    await page.fill("#reply", "A replacement is on its way.");
    await page.click("#save");
    expect(grade({ success: true, finalState: await task("hard-helpdesk").inspect!(page) }, task("hard-helpdesk").expect).passed).toBe(true);

    await page.click("#back");
    await page.click("text=Previous");
    await page.click('button[data-id="1043"]');
    await page.selectOption("#assignee", "Priya Shah");
    await page.click("#save");
    const after = grade({ success: true, finalState: await task("hard-helpdesk").inspect!(page) }, task("hard-helpdesk").expect);
    expect(after.failures.join()).toMatch(/no other ticket changed/);
    await page.close();
  });

  it("pricing: the yearly numbers are behind the toggle", async () => {
    const page = await open("pricing.html");
    expect(await page.textContent("#team")).toBe("$55 / month");
    await page.check('input[value="yearly"]');
    expect(await page.textContent("#team")).toBe("$45 / month, billed yearly");
    const answer = (a: string) => grade({ success: true, answer: a }, task("hard-pricing").expect).passed;
    expect(answer("Team, $732 for the year")).toBe(true);
    expect(answer("Starter, $504")).toBe(false);
    expect(answer("Team, $900")).toBe(false);
    await page.close();
  });

  it("inbox: the correction is in a collapsed reply", async () => {
    const page = await open("inbox.html");
    await page.click("text=Rent update for 2027");
    expect(await page.textContent("#messages")).not.toContain("March");
    await page.click("#more");
    expect(await page.textContent("#messages")).toContain("March 1, 2027");
    const answer = (a: string) => grade({ success: true, answer: a }, task("hard-inbox").expect).passed;
    expect(answer("$1,450 per month from March 1, 2027")).toBe(true);
    expect(answer("$1,450 per month from February 1, 2027")).toBe(false);
    expect(answer("$1,600, effective immediately")).toBe(false);
    await page.close();
  });
});
