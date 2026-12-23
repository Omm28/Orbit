// ──────────────────────────────────────────────────
//  Tool: Hover
// ──────────────────────────────────────────────────

import { PageManager } from "../browser/PageManager";
import { orbitSelector } from "../types";

export async function hover(pageManager: PageManager, orbitId: number): Promise<void> {
  const sel = orbitSelector(orbitId);
  const frame = await pageManager.getFrameForOrbitId(orbitId);
  await frame.hover(sel, { timeout: 10_000 });
  await frame.waitForTimeout(300);
}
