// ──────────────────────────────────────────────────
//  Tool: Wait
//  Exports: waitForElement, waitForText
// ──────────────────────────────────────────────────

import { PageManager } from "../browser/PageManager";

export async function waitForElement(
  pageManager: PageManager,
  selector: string,
  timeout: number,
): Promise<void> {
  const page = await pageManager.getPage();
  await page.waitForSelector(selector, { state: "visible", timeout });
}

export async function waitForText(
  pageManager: PageManager,
  text: string,
  timeout: number,
): Promise<void> {
  const page = await pageManager.getPage();
  // Use getByText to find the text anywhere on the page
  await page.getByText(text).first().waitFor({ state: "visible", timeout });
}
