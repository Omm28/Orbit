// ──────────────────────────────────────────────────
//  Tool: Click  (with self-healing overlay dismissal)
// ──────────────────────────────────────────────────

import { Page } from "playwright";
import { PageManager } from "../browser/PageManager";
import { Guardrails } from "../agent/Guardrails";
import { orbitSelector } from "../types";
import { logger } from "../utils/logger";

/**
 * Overlay buttons to try, most conservative first: closing or rejecting is
 * preferred over accepting, so the agent does not opt the user in to
 * anything it doesn't have to. "Agree" buttons are left out entirely; they
 * are usually terms-of-service consent, not an overlay to get rid of.
 */
export const DISMISS_SELECTORS = [
  "button[aria-label*='close' i]",
  "button:has-text('close')",
  "button:has-text('dismiss')",
  "button:has-text('no thanks')",
  "button:has-text('reject')",
  "button:has-text('decline')",
  ".modal-close",
  ".modal .close",
  "[class*='modal' i] [class*='close' i]",
  "button[class*='close' i]",
  "button[id*='close' i]",
  "a[class*='close' i]",
  "#cookie-dismiss",
  // Last resort: some cookie walls offer nothing but "Accept".
  "[class*='cookie' i] button:has-text('accept')",
  "[id*='cookie' i] button:has-text('accept')",
  "#cookie-accept",
];

/**
 * True only when Playwright reports that another element sits on top of the
 * target. A plain timeout (element missing, disabled, still animating) is
 * not an overlay and must not trigger clicks on unrelated buttons.
 */
export function isInterceptionError(message: string): boolean {
  return /intercepts pointer events/i.test(message);
}

export async function click(
  pageManager: PageManager,
  orbitId: number,
  guardrails?: Guardrails,
): Promise<void> {
  const sel = orbitSelector(orbitId);
  logger.action(`click  → orbitId=${orbitId}  (${sel})`);
  const page = await pageManager.getPage();

  try {
    await clickInAnyFrame(page, sel);
    await page.waitForTimeout(500);
  } catch (err: any) {
    if (!isInterceptionError(err.message ?? "")) throw err;

    logger.warn(`[Self-Healing] Click intercepted by an overlay. Looking for a safe way to dismiss it...`);
    const dismissed = await dismissOverlay(page, guardrails);
    if (!dismissed) {
      logger.warn(`[Self-Healing] No safe dismiss button found. Raising original error.`);
      throw err;
    }

    pageManager.selfHealingCount++;
    logger.success(`[Self-Healing] Overlay dismissed. Retrying original click...`);
    await clickInAnyFrame(page, sel);
    await page.waitForTimeout(500);
  }
}

/**
 * Clicks the element in the main frame, or in whichever child frame holds
 * it (e.g. a same-origin iframe inside a shadow root). Playwright's
 * page-level click only searches the main frame.
 */
async function clickInAnyFrame(page: Page, sel: string): Promise<void> {
  if (await page.locator(sel).count() > 0) {
    await page.click(sel, { timeout: 6000 });
    return;
  }
  for (const frame of page.frames()) {
    if (frame === page.mainFrame()) continue;
    try {
      if (await frame.locator(sel).count() > 0) {
        await frame.locator(sel).click({ timeout: 6000 });
        return;
      }
    } catch {
      // this frame didn't have it — try the next one
    }
  }
  // Not found anywhere: let Playwright's own error surface.
  await page.click(sel, { timeout: 6000 });
}

/**
 * Clicks the first visible dismiss button that the guardrails allow.
 * Exported for tests.
 */
export async function dismissOverlay(page: Page, guardrails?: Guardrails): Promise<boolean> {
  for (const selector of DISMISS_SELECTORS) {
    try {
      const locator = page.locator(selector).first();
      if (!(await locator.isVisible())) continue;

      if (guardrails) {
        const info = await locator.evaluate((el) => ({
          text:      (el as HTMLElement).innerText?.trim() || undefined,
          ariaLabel: el.getAttribute("aria-label") || undefined,
          id:        el.id || undefined,
          name:      el.getAttribute("name") || undefined,
          href:      el.getAttribute("href") || undefined,
        }));
        const verdict = guardrails.checkElement(info);
        if (!verdict.allowed) {
          logger.warn(`[Self-Healing] Skipping "${selector}": ${verdict.reason}`);
          continue;
        }
      }

      logger.dim(`[Self-Healing] Clicking overlay control "${selector}".`);
      await locator.click({ timeout: 2000 });
      await page.waitForTimeout(500);
      return true;
    } catch {
      // ignore locator errors and try the next selector
    }
  }
  return false;
}
