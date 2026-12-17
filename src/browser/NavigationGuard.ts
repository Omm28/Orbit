// ──────────────────────────────────────────────────
//  Orbit – Navigation guard
//  Applies the safety policy at the network layer. Every main-frame
//  navigation in the browser context (link clicks, form submits, script
//  redirects, popups) is checked before it is sent, not only the agent's
//  explicit navigate action.
// ──────────────────────────────────────────────────

import { BrowserContext, Request, Route } from "playwright";
import { Guardrails } from "../agent/Guardrails";
import { logger } from "../utils/logger";

export interface BlockedNavigation {
  url:    string;
  reason: string;
  method: string;
}

export class NavigationGuard {
  private blocked: BlockedNavigation[] = [];
  private bypass = false;
  private allowedOnce?: string;

  constructor(private readonly guardrails: Guardrails) {}

  /** Call once per browser context, including contexts recreated by checkpoint restore. */
  async install(context: BrowserContext): Promise<void> {
    await context.route("**/*", (route, request) => this.handle(route, request));
  }

  /**
   * Runs fn with the guard switched off. Used only while an action the user
   * explicitly approved is being dispatched; callers keep fn as short as
   * possible, so pages loaded afterwards are guarded again.
   */
  async withBypass<T>(fn: () => Promise<T>): Promise<T> {
    this.bypass = true;
    try {
      return await fn();
    } finally {
      this.bypass = false;
    }
  }

  /** Lets exactly this URL through while fn runs (an approved, blocked navigation). Redirects elsewhere are still checked. */
  async allowingOnly<T>(url: string, fn: () => Promise<T>): Promise<T> {
    this.allowedOnce = url;
    try {
      return await fn();
    } finally {
      this.allowedOnce = undefined;
    }
  }

  /** Returns and clears the navigations blocked since the last call. */
  takeBlocked(): BlockedNavigation[] {
    const blocked = this.blocked;
    this.blocked = [];
    return blocked;
  }

  private async handle(route: Route, request: Request): Promise<void> {
    if (this.bypass || !request.isNavigationRequest() || !isMainFrame(request)) {
      return route.fallback();
    }
    if (this.allowedOnce !== undefined && request.url() === this.allowedOnce) {
      return route.fallback();
    }

    const verdict = this.guardrails.checkNavigationUrl(request.url());
    if (verdict.allowed) {
      return route.fallback();
    }

    const reason = verdict.reason ?? "Blocked by safety policy.";
    this.blocked.push({ url: request.url(), reason, method: request.method() });
    logger.info(`[NavigationGuard] Blocked navigation to ${request.url()}: ${reason}`);
    return route.abort("blockedbyclient");
  }
}

function isMainFrame(request: Request): boolean {
  try {
    return request.frame().parentFrame() === null;
  } catch {
    // Service worker requests have no frame; they are not page navigations.
    return false;
  }
}
