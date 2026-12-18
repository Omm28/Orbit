// ──────────────────────────────────────────────────
//  Tool: Navigate
// ──────────────────────────────────────────────────

import { PageManager } from "../browser/PageManager";

export async function navigate(pageManager: PageManager, url: string): Promise<void> {
  const page = await pageManager.getPage();
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
}
