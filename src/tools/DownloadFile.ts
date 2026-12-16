// ──────────────────────────────────────────────────
//  Tool: DownloadFile
// ──────────────────────────────────────────────────

import fs from "fs";
import path from "path";
import { PageManager } from "../browser/PageManager";
import { orbitSelector } from "../types";
import { logger } from "../utils/logger";

export async function downloadFile(
  pageManager: PageManager,
  orbitId: number,
  saveDir: string,
): Promise<string> {
  const sel = orbitSelector(orbitId);
  logger.action(`downloadFile → orbitId=${orbitId}  saveDir="${saveDir}"`);
  const page = await pageManager.getPage();
  // The trigger may be inside an iframe; the download event fires on the page.
  const frame = await pageManager.getFrameForOrbitId(orbitId);

  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 30_000 }),
    frame.click(sel, { timeout: 10_000 }),
  ]);

  // The site chooses the suggested name: keep only the file name, so
  // "../../.bashrc" cannot write outside the download folder.
  const suggestedName = path.basename(download.suggestedFilename()) || "download";
  fs.mkdirSync(saveDir, { recursive: true });
  const savePath = path.join(saveDir, suggestedName);
  await download.saveAs(savePath);
  logger.dim(`File downloaded → ${savePath}`);
  return savePath;
}
