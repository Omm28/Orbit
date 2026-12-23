// ──────────────────────────────────────────────────
//  Orbit – Navigation guard
//  Applies the safety policy at the network layer. Every main-frame
//  navigation in the browser context (link clicks, form submits, script
//  redirects, popups) is checked before it is sent, not only the agent's
//  explicit navigate action. What is not a navigation, or is an allowed
//  one, goes on to the request guard, which asks before anything that
//  would change something is sent. A blocked navigation that carries a form
//  waits there too: approving it sends that form, not a second try at it.
// ──────────────────────────────────────────────────

import { BrowserContext, Request, Route } from "playwright";
import { Guardrails } from "../agent/Guardrails";
import { RequestGuard } from "../guard/RequestGuard";
import { logger } from "../utils/logger";

export interface BlockedNavigation {
  url:    string;
  reason: string;
  method: string;
}

export class NavigationGuard {
  private blocked: BlockedNavigation[] = [];
  private allowedOnce?: string;

  constructor(
    private readonly guardrails: Guardrails,
    readonly requests?: RequestGuard,
    /** Whether the user may be asked about a form sent to an address the policy blocks. Otherwise it is just stopped. */
    private readonly options: { askAboutBlockedForms?: boolean } = {},
  ) {}

  /** Call once per browser context, including contexts recreated by checkpoint restore. */
  async install(context: BrowserContext): Promise<void> {
    // What pages of an earlier context were waiting for died with them.
    await this.requests?.refuseAll();
    await context.route("**/*", (route, request) => this.handle(route, request).catch(async (err) => {
      // A request that cannot be judged is not sent.
      logger.warn(`[NavigationGuard] Stopped a request that could not be checked: ${err instanceof Error ? err.message : err}`);
      await route.abort("blockedbyclient").catch(() => undefined);
    }));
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
    const pass = () => this.requests ? this.requests.handle(route, request) : route.fallback();
    if (!request.isNavigationRequest() || !isMainFrame(request)) return pass();
    if (this.allowedOnce !== undefined && request.url() === this.allowedOnce) return pass();

    const verdict = this.guardrails.checkNavigationUrl(request.url());
    if (verdict.allowed) return pass();

    const reason = verdict.reason ?? "Blocked by safety policy.";
    if (request.method() !== "GET" && this.requests && this.options.askAboutBlockedForms !== false) {
      return this.requests.holdNavigation(route, request, reason);
    }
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
