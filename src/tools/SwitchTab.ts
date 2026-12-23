// ──────────────────────────────────────────────────
//  Tool: SwitchTab
// ──────────────────────────────────────────────────

import { PageManager } from "../browser/PageManager";

export async function switchTab(pageManager: PageManager, tabId: number): Promise<void> {
  await pageManager.switchTab(tabId);
  // Brief pause for the newly focused tab to settle
  const page = await pageManager.getPage();
  await page.waitForTimeout(300);
}
