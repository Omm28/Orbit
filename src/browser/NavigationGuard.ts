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

import { Browser, BrowserContext, Page, Request, Route } from "playwright";
import { Guardrails } from "../agent/Guardrails";
import { RequestGuard } from "../guard/RequestGuard";
import { withoutPrivate } from "../guard/effects";
import { logger } from "../utils/logger";

export interface BlockedNavigation {
  url:    string;
  reason: string;
  method: string;
}

const MAX_RECORDED = 200;

export class NavigationGuard {
  private blocked: BlockedNavigation[] = [];
  /** Every navigation stopped so far, also those a page tried on its own between two actions. */
  readonly stopped: BlockedNavigation[] = [];
  private allowedOnce?: string;

  constructor(
    private readonly guardrails: Guardrails,
    readonly requests?: RequestGuard,
    /** Whether the user may be asked about a form sent to an address the policy blocks. Otherwise it is just stopped. */
    private readonly options: { askAboutBlockedForms?: boolean; /** Someone else answers the page's confirm() and prompt(). */ leaveDialogs?: boolean } = {},
  ) {}

  /** Call once per browser context, including contexts recreated by checkpoint restore. */
  async install(context: BrowserContext): Promise<void> {
    // What pages of an earlier context were waiting for died with them.
    await this.requests?.refuseAll();
    // With no listener at all, Playwright cancels every dialog at once, also for other clients of this browser.
    if (this.options.leaveDialogs) context.on("dialog", () => undefined);
    else if (this.requests) context.on("dialog", (dialog) => this.requests!.dialog(dialog));
    const { requests } = this;
    if (requests) {
      const listen = (page: Page) => { page.on("websocket", (ws) => requests.opened(ws.url())); };
      context.pages().forEach(listen);
      context.on("page", listen);
      await context.routeWebSocket(/.*/, (ws) => requests.socket(ws));
      // Chromium's newer connections, which nothing can stand in front of. Pages fall back to the usual ones.
      await context.addInitScript(() => {
        const page = globalThis as { WebSocketStream?: unknown; WebTransport?: unknown };
        delete page.WebSocketStream;
        delete page.WebTransport;
        // Speculation rules fetch a page ahead of time, past every check there is, and a click
        // then opens it from memory. Without them it loads as usual. (Rules sent as a file: lastDoor.ts.)
        const clear = () => document.querySelectorAll('script[type="speculationrules" i]').forEach((script) => script.remove());
        new MutationObserver(clear).observe(document, { childList: true, subtree: true });
      });
    }
    await context.route("**/*", (route, request) => this.handle(route, request).catch(async (err) => {
      // A request that cannot be judged is not sent.
      logger.warn(`[NavigationGuard] Stopped a request that could not be checked: ${err instanceof Error ? err.message : err}`);
      await route.abort("blockedbyclient").catch(() => undefined);
    }));
  }

  /**
   * Call once per browser, for what page routing does not see: requests
   * without a page, and where a server redirects a tab.
   */
  async watch(browser: Browser): Promise<void> {
    await this.requests?.watch(browser, (url, afterYes) => {
      // An approved order ends on /checkout/thank-you: only another site is news then.
      const verdict = url === this.allowedOnce ? { allowed: true } : this.guardrails.checkNavigationUrl(url, { anyPath: afterYes });
      if (!verdict.allowed) this.block(url, verdict.reason);
      return verdict.allowed;
    });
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
    this.block(request.url(), reason, request.method());
    // An abort puts an error page in the page's place, and with it goes whatever is
    // still waiting for an answer. "204 No Content" leaves the page as it is, but
    // one that was still loading then never finishes, so only when it matters.
    return this.requests?.next ? route.fulfill({ status: 204 }) : route.abort("blockedbyclient");
  }

  private block(url: string, reason = "Blocked by safety policy.", method = "GET"): void {
    this.blocked.push({ url, reason, method });
    // A page can try for ever.
    if (this.stopped.length < MAX_RECORDED) this.stopped.push({ url: withoutPrivate(url), reason, method });
    logger.info(`[NavigationGuard] Blocked navigation to ${url}: ${reason}`);
  }
}

function isMainFrame(request: Request): boolean {
  try {
    return request.frame().parentFrame() === null;
  } catch {
    // The first page load of a new tab, asked for before the tab is there. (A service
    // worker has no frame either, but those are off, and they load no pages.)
    return request.isNavigationRequest();
  }
}
