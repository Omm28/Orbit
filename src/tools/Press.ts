// ──────────────────────────────────────────────────
//  Tool: Press
// ──────────────────────────────────────────────────

import { PageManager } from "../browser/PageManager";
import { orbitSelector } from "../types";

export async function press(pageManager: PageManager, orbitId: number, key: string): Promise<void> {
  const sel = orbitSelector(orbitId);
  const frame = await pageManager.getFrameForOrbitId(orbitId);
  await frame.press(sel, key, { timeout: 10_000, noWaitAfter: true });
  await frame.waitForTimeout(300);
}
