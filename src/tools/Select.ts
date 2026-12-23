// ──────────────────────────────────────────────────
//  Tool: Select
// ──────────────────────────────────────────────────

import { PageManager } from "../browser/PageManager";
import { orbitSelector } from "../types";

export async function select(pageManager: PageManager, orbitId: number, value: string): Promise<void> {
  const sel = orbitSelector(orbitId);
  const frame = await pageManager.getFrameForOrbitId(orbitId);
  // selectOption matches by value, label, or index string
  await frame.selectOption(sel, value, { timeout: 10_000 });
  await frame.waitForTimeout(300);
}
