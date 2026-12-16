// ──────────────────────────────────────────────────
//  Tool: UploadFile
// ──────────────────────────────────────────────────

import { PageManager } from "../browser/PageManager";
import { orbitSelector } from "../types";
import { logger } from "../utils/logger";

export async function uploadFile(pageManager: PageManager, orbitId: number, filePath: string): Promise<void> {
  const sel = orbitSelector(orbitId);
  logger.action(`uploadFile → orbitId=${orbitId}  path="${filePath}"`);
  // The input may be inside an iframe; find the frame that holds it.
  const frame = await pageManager.getFrameForOrbitId(orbitId);
  await frame.setInputFiles(sel, filePath);
}
