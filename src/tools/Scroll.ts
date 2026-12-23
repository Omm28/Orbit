// ──────────────────────────────────────────────────
//  Tool: Scroll
// ──────────────────────────────────────────────────

import { PageManager } from "../browser/PageManager";

export async function scroll(
  pageManager: PageManager,
  direction: "up" | "down" | "left" | "right",
  amount: number,
): Promise<void> {
  const page = await pageManager.getPage();

  const deltaX = direction === "left" ? -amount : direction === "right" ? amount : 0;
  const deltaY = direction === "up"   ? -amount : direction === "down"  ? amount : 0;

  await page.mouse.wheel(deltaX, deltaY);
  await page.waitForTimeout(400);
}
