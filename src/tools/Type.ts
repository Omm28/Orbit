// ──────────────────────────────────────────────────
//  Tool: Type
// ──────────────────────────────────────────────────

import { PageManager } from "../browser/PageManager";
import { orbitSelector } from "../types";

export async function type(pageManager: PageManager, orbitId: number, text: string): Promise<void> {
  const sel = orbitSelector(orbitId);
  const frame = await pageManager.getFrameForOrbitId(orbitId);
  await frame.fill(sel, text, { timeout: 10_000 });
}
