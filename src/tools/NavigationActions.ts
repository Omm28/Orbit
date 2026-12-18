// ──────────────────────────────────────────────────
//  Tool: Navigation Actions
//  Exports: goBack, goForward, refresh
// ──────────────────────────────────────────────────

import { PageManager } from "../browser/PageManager";

export async function goBack(pageManager: PageManager): Promise<void> {
  const page = await pageManager.getPage();
  await page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 });
}

export async function goForward(pageManager: PageManager): Promise<void> {
  const page = await pageManager.getPage();
  await page.goForward({ waitUntil: "domcontentloaded", timeout: 15_000 });
}

export async function refresh(pageManager: PageManager): Promise<void> {
  const page = await pageManager.getPage();
  await page.reload({ waitUntil: "domcontentloaded", timeout: 15_000 });
}
