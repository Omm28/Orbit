// ──────────────────────────────────────────────────
//  Tool: UploadFile
// ──────────────────────────────────────────────────

import { PageManager } from "../browser/PageManager";
import { orbitSelector } from "../types";

export async function uploadFile(pageManager: PageManager, orbitId: number, filePath: string): Promise<void> {
  const sel = orbitSelector(orbitId);
  // The input may be inside an iframe; find the frame that holds it.
  const frame = await pageManager.getFrameForOrbitId(orbitId);
  await frame.setInputFiles(sel, filePath);
}
