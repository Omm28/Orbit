// ──────────────────────────────────────────────────
//  Orbit – Executor
//  Runs one action: pre-action check, the action, screenshot and snapshot,
//  post-action check, and the network guard's verdict.
// ──────────────────────────────────────────────────

import { PageManager } from "../browser/PageManager";
import { AgentAction, PageSnapshot, StepResult } from "../types";
import { Guardrails        } from "./Guardrails";
import { SafetyViolation   } from "./SafetyViolation";
import { loadPolicy        } from "./Policy";
import { NavigationGuard   } from "../browser/NavigationGuard";
import { navigate           } from "../tools/Navigate";
import { click              } from "../tools/Click";
import { type               } from "../tools/Type";
import { press              } from "../tools/Press";
import { hover              } from "../tools/Hover";
import { scroll             } from "../tools/Scroll";
import { select             } from "../tools/Select";
import { uploadFile         } from "../tools/UploadFile";
import { downloadFile       } from "../tools/DownloadFile";
import { goBack, goForward, refresh } from "../tools/NavigationActions";
import { waitForElement, waitForText } from "../tools/Wait";
import { switchTab          } from "../tools/SwitchTab";
import { logger             } from "../utils/logger";
import { sameElement        } from "./describe";
import { Secrets } from "./secrets";

export class Executor {
  private readonly downloadDir:      string;
  private readonly guardrails:       Guardrails;
  private readonly navigationGuard?: NavigationGuard;

  private readonly secrets: Secrets;

  constructor(
    private readonly pageManager: PageManager,
    options: { downloadDir?: string; guardrails?: Guardrails; navigationGuard?: NavigationGuard; secrets?: Secrets } = {},
  ) {
    this.secrets         = options.secrets ?? Secrets.none();
    this.downloadDir     = options.downloadDir ?? "./downloads";
    // Built here only when none is passed in: it masks this executor's secrets like the run's own.
    this.guardrails      = options.guardrails ?? new Guardrails(loadPolicy(), (text) => this.secrets.mask(text));
    this.navigationGuard = options.navigationGuard;
  }

  /**
   * Runs one action. With approved=true (the user said yes to an action the
   * pre-action check blocked) only that check is skipped. Where the action
   * leads is still guarded: a navigation it starts goes through the network
   * guard (a checkout page or another site needs its own yes), and the page
   * it ends on is checked, except for confirmation phrases, which an
   * approved purchase is expected to show.
   */
  async run(
    action: AgentAction,
    currentSnapshot: PageSnapshot,
    opts: { approved?: boolean; activeSubtask?: string } = {},
  ): Promise<StepResult> {
    const approved = !!opts.approved;
    // An approved navigate was a yes to that very URL: let it load rather
    // than ask again at the network guard. Where it redirects is still checked.
    const url = approved && action.action === "navigate" ? absoluteUrl(action.url) : undefined;
    const run = () => this.execute(action, currentSnapshot, {
      checkBefore: !approved, approved, allowedUrl: url, activeSubtask: opts.activeSubtask,
    });
    return url && this.navigationGuard ? this.navigationGuard.allowingOnly(url, run) : run();
  }

  /**
   * The user approved a navigation the network guard blocked. Only that URL
   * is let through, and the page it ends on is still checked: a server-side
   * redirect from it (which routing cannot see) is caught there.
   *
   * A GET is loaded directly rather than repeating the action, which has
   * already run (a click that saved something and then navigated must not
   * run twice). A form POST never reached the server, so the action itself
   * is repeated to send it; loading the URL with GET would drop the form.
   * The block left Chromium's error page in place of the form, so Orbit
   * goes back to it first, and sends it only if it is the same form with
   * the same values the user saw when they approved.
   */
  async allowNavigation(
    blocked: { url: string; method?: string },
    original: { action: AgentAction; snapshot: PageSnapshot },
    opts: { activeSubtask?: string; actionApproved?: boolean } = {},
  ): Promise<StepResult> {
    const isGet = (blocked.method ?? "GET").toUpperCase() === "GET";
    const action: AgentAction = isGet ? { action: "navigate", url: blocked.url } : original.action;
    let snapshot: PageSnapshot = { url: "", title: "", elements: [] };
    if (!isGet) {
      const restored = await this.backToForm(original.snapshot, original.action, opts.activeSubtask);
      if (!restored) {
        return { action, error: "Could not get back to the form after the block, so it was not sent. Ask for this step again." };
      }
      snapshot = restored;
    }
    // Only this URL is let through. A repeated POST skips the pre-action
    // check only if the user already approved that action.
    const run = () => this.execute(action, snapshot, {
      checkBefore: !isGet && !opts.actionApproved, approved: true, allowedUrl: blocked.url, activeSubtask: opts.activeSubtask,
    });
    return this.navigationGuard ? this.navigationGuard.allowingOnly(blocked.url, run) : run();
  }

  /** Leaves the error page a blocked POST left behind; returns the form page if it is unchanged. */
  private async backToForm(before: PageSnapshot, action: AgentAction, activeSubtask?: string): Promise<PageSnapshot | undefined> {
    const page = await this.pageManager.getPage();
    if (page.url().startsWith("chrome-error://")) {
      await page.goBack({ waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => null);
    }
    const now = await this.pageManager.snapshot(activeSubtask);
    if ("orbitId" in action && !sameElement(before, now, action.orbitId)) return undefined;
    const valueOf = (s: PageSnapshot, id: number) => s.elements.find((e) => e.orbitId === id)?.value;
    const sameValues = before.elements.every((e) => e.value === undefined || valueOf(now, e.orbitId) === e.value);
    return sameValues ? now : undefined;
  }

  private async execute(
    action: AgentAction,
    currentSnapshot: PageSnapshot,
    { checkBefore, approved, allowedUrl, activeSubtask }: {
      checkBefore: boolean; approved: boolean; allowedUrl?: string; activeSubtask?: string;
    },
  ): Promise<StepResult> {
    const result: StepResult = { action };

    // Navigations blocked before this action started (a page's own timer
    // redirect, say) are not this action's doing; log and drop them so they
    // are not blamed on it.
    for (const stale of this.navigationGuard?.takeBlocked() ?? []) {
      logger.warn(`[NavigationGuard] The page tried to navigate to ${stale.url} on its own; it was blocked.`);
    }


    const safety = checkBefore ? this.guardrails.check(action, currentSnapshot) : { allowed: true } as const;
    if (!safety.allowed) {
      const violation = new SafetyViolation("pre-action", safety.reason ?? "Blocked by safety guardrail.");
      logger.info(`Guardrail (pre-action): ${violation.reason}`);
      return { action, error: violation.message, violation };
    }

    const checkWhereItLed = () => {
      if (!result.snapshot) return;
      const postSafety = this.guardrails.checkPostAction(action, result.snapshot, { before: currentSnapshot, allowedUrl, approved });
      if (postSafety.allowed) return;
      const violation = new SafetyViolation("post-action", postSafety.reason ?? "Post-action safety check failed.");
      logger.info(`Guardrail (post-action): ${violation.reason}`);
      result.violation = violation;
      result.error = violation.message;
    };

    try {
      await this.dispatch(action);
      // The screenshot is only a record: if the browser cannot take one
      // (it happens under load), the action still worked.
      result.screenshotPath = await this.pageManager.takeScreenshot().catch((err) => {
        logger.warn(`Could not take a screenshot: ${err instanceof Error ? err.message : err}`);
        return undefined;
      });
      // Same subtask as the planner's snapshot, so elements keep the same
      // ranking and, where the page did not change, the same orbitIds.
      result.snapshot = await this.pageManager.snapshot(activeSubtask);

      // Look at where the action led: risky outcomes the pre-action check
      // could not see coming (an icon-only button, a redirect).
      checkWhereItLed();

    } catch (err: unknown) {
      // Playwright appends a multi-line "Call log"; the first line says what happened.
      const message = (err instanceof Error ? err.message : String(err)).split("\n")[0].trim();
      logger.info(`Action failed: ${message}`);
      result.error = message;

      try {
        result.screenshotPath = await this.pageManager.takeScreenshot();
        result.snapshot = await this.pageManager.snapshot(activeSubtask);
      } catch { /* ignore secondary failures */ }
      // A failed action can still have changed the page (a click that timed
      // out while its navigation went ahead): check where it led all the same.
      checkWhereItLed();
    }

    // NETWORK GUARD: navigations this action triggered that were blocked
    // before loading. Takes precedence over other errors (a blocked page.goto
    // also throws net::ERR_BLOCKED_BY_CLIENT).
    const blocked = this.navigationGuard?.takeBlocked() ?? [];
    if (blocked.length > 0) {
      const violation = new SafetyViolation("network", `Stopped before loading: ${blocked[0].reason}`, blocked[0].url, blocked[0].method);
      result.violation = violation;
      result.error = violation.message;
    }

    return result;
  }

  /** Performs the action itself, with no checks: execute() does those around it. */
  private async dispatch(action: AgentAction): Promise<void> {
    switch (action.action) {
      // ── Navigation ──────────────────────────────
      case "navigate":
        await navigate(this.pageManager, action.url);
        break;

      case "goBack":
        await goBack(this.pageManager);
        break;

      case "goForward":
        await goForward(this.pageManager);
        break;

      case "refresh":
        await refresh(this.pageManager);
        break;

      // ── Element interaction ──────────────────────
      case "click":
        await click(this.pageManager, action.orbitId, this.guardrails);
        break;

      case "type":
        await type(this.pageManager, action.orbitId, this.secrets.fill(action.text));
        break;

      case "press":
        await press(this.pageManager, action.orbitId, action.key);
        break;

      case "hover":
        await hover(this.pageManager, action.orbitId);
        break;

      case "select":
        await select(this.pageManager, action.orbitId, action.value);
        break;

      case "uploadFile":
        // Uploads stay sandboxed even for approved actions.
        const upload = this.guardrails.checkUpload(action.filePath);
        if (!upload.allowed) throw new Error(upload.reason);
        await uploadFile(this.pageManager, action.orbitId, upload.path!);
        break;

      case "downloadFile":
        await downloadFile(this.pageManager, action.orbitId, this.downloadDir);
        break;

      // ── Scroll ───────────────────────────────────
      case "scroll":
        await scroll(this.pageManager, action.direction, action.amount);
        break;

      // ── Wait ─────────────────────────────────────
      case "waitForElement":
        await waitForElement(this.pageManager, action.selector, action.timeout);
        break;

      case "waitForText":
        await waitForText(this.pageManager, action.text, action.timeout);
        break;

      // ── Page read ────────────────────────────────
      case "readPage":
        break; // the snapshot is taken by execute()

      // ── Tab switching ───────────────────────────
      case "switchTab":
        await switchTab(this.pageManager, action.tabId);
        break;

      // finish never reaches the executor: the agent loop handles it.
      case "finish":
        break;
    }
  }
}

/** The URL as the browser will request it ("https://site.com" → "https://site.com/"), or undefined if it is not absolute. */
function absoluteUrl(url: string): string | undefined {
  try { return new URL(url).href; } catch { return undefined; }
}
