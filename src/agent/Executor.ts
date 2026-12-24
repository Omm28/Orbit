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
import { Phase } from "../guard/effects";

export class Executor {
  private readonly downloadDir:      string;
  private readonly guardrails:       Guardrails;
  private readonly navigationGuard?: NavigationGuard;

  private readonly secrets: Secrets;
  /** The browser work of an action whose page load is paused; it ends once that is answered. */
  private unfinished?: Promise<unknown>;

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
   * It is loaded directly rather than by repeating the action, which has
   * already run: a click that saved something and then navigated must not
   * run twice. A blocked form never comes here; it waits in the request
   * guard, and approving it sends that very form.
   */
  async allowNavigation(
    blocked: { url: string; method?: string },
    opts: { activeSubtask?: string } = {},
  ): Promise<StepResult> {
    const action: AgentAction = { action: "navigate", url: blocked.url };
    if ((blocked.method ?? "GET").toUpperCase() !== "GET") {
      return { action, error: "The page tried to send a form there. It was stopped, and opening the address without the form would not do the same." };
    }
    const run = () => this.execute(action, { url: "", title: "", elements: [] }, {
      checkBefore: false, approved: true, allowedUrl: blocked.url, activeSubtask: opts.activeSubtask,
    });
    return this.navigationGuard ? this.navigationGuard.allowingOnly(blocked.url, run) : run();
  }

  private async execute(
    action: AgentAction,
    currentSnapshot: PageSnapshot,
    { checkBefore, approved, allowedUrl, activeSubtask }: {
      checkBefore: boolean; approved: boolean; allowedUrl?: string; activeSubtask?: string;
    },
  ): Promise<StepResult> {
    const result: StepResult = { action };
    const requests = this.navigationGuard?.requests;

    // The page sent something after the last action had finished (an order
    // placed two seconds after the click). It is still paused: ask about it
    // before doing anything else.
    const late = this.heldRequest(action);
    if (late) return late;

    // Navigations blocked before this action started (a page's own timer
    // redirect, say) are not this action's doing; log and drop them so they
    // are not blamed on it.
    for (const stale of this.navigationGuard?.takeBlocked() ?? []) {
      logger.warn(`[NavigationGuard] The page tried to navigate to ${stale.url} on its own; it was blocked.`);
    }

    const safety = checkBefore ? this.guardrails.check(action, currentSnapshot) : { allowed: true } as const;
    if (!safety.allowed) {
      const violation = new SafetyViolation("pre-action", safety.reason ?? "Blocked by safety guardrail.", undefined, undefined, undefined, undefined, safety.final);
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

    const perform = async () => { try {
      const phase = PHASE[action.action];
      if (phase) requests?.enter(phase);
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
    } };
    await this.unlessPageIsHeld(perform);

    // NETWORK GUARD: navigations this action triggered that were blocked
    // before loading. Takes precedence over other errors (a blocked page.goto
    // also throws net::ERR_BLOCKED_BY_CLIENT).
    // When a request is held as well, that comes first: what the page then does may depend on it.
    const blocked = requests?.next ? [] : this.navigationGuard?.takeBlocked() ?? [];
    if (blocked.length > 0) {
      const violation = new SafetyViolation("network", `Stopped before loading: ${blocked[0].reason}`, blocked[0].url, blocked[0].method);
      result.violation = violation;
      result.error = violation.message;
    }

    // REQUEST GUARD: something this action made the page send is paused.
    // The action may have "failed" only because the page is waiting for it.
    if (!result.violation && requests?.next) {
      const { reason, url, method, question } = requests.next;
      result.violation = new SafetyViolation("request", reason, url, method, question);
      result.error = result.violation.message;
    }

    return result;
  }

  /** Runs browser work, but stops waiting for it when the page is paused on a request the user must see first. */
  private async unlessPageIsHeld(work: () => Promise<void>): Promise<void> {
    const requests = this.navigationGuard?.requests;
    const done = work();
    if (!requests) return done;
    this.unfinished = done.catch(() => undefined);
    await Promise.race([done, requests.navigationHeld()]);
  }

  /** The user said no to the paused request. Anything else that is waiting belongs to the same action and goes with it. */
  async refuseHeldRequest(): Promise<void> {
    const requests = this.navigationGuard?.requests;
    // The page may send its next request as soon as this one is refused.
    for (let i = 0; requests?.next && i < 20; i++) {
      await requests.refuseAll();
      await this.settled();
    }
  }

  /** Waits for the browser work that a paused request interrupted, unless the page is paused again. */
  private async settled(): Promise<void> {
    await Promise.race([this.unfinished, this.navigationGuard?.requests?.navigationHeld()]);
  }

  /** The page as it is now, or undefined when it is paused on a request that needs an answer first. */
  async look(activeSubtask?: string): Promise<PageSnapshot | undefined> {
    let snapshot: PageSnapshot | undefined;
    let failure: { error: unknown } | undefined;
    await this.unlessPageIsHeld(async () => {
      try { snapshot = await this.pageManager.snapshot(activeSubtask); } catch (error) { failure = { error }; }
    });
    if (this.navigationGuard?.requests?.next?.navigation) return undefined;
    if (failure) throw failure.error;
    return snapshot;
  }

  /** A block for a request that was already waiting before this action, if there is one. */
  heldRequest(action: AgentAction): StepResult | undefined {
    const held = this.navigationGuard?.requests?.next;
    if (!held) return undefined;
    const violation = new SafetyViolation("request", held.reason, held.url, held.method, held.question, true);
    return { action, error: violation.message, violation };
  }

  /**
   * The user approved the paused request: send that one and look at what
   * came of it. If it was waiting before the action, the action runs next,
   * as long as its element is still the one the model chose.
   */
  async sendHeldRequest(
    violation: SafetyViolation,
    original: { action: AgentAction; snapshot: PageSnapshot },
    opts: { activeSubtask?: string; approved?: boolean } = {},
  ): Promise<StepResult> {
    const { action, snapshot: before } = original;
    const requests = this.navigationGuard?.requests;
    const held = requests?.next;
    const sent = await held?.send();
    if (!sent) return { action, error: "The page had stopped waiting for this request, so it was not sent. Nothing was changed." };

    await this.settled();
    let snapshot = before;
    let screenshotPath: string | undefined;
    await this.unlessPageIsHeld(async () => {
      // It has been sent: whatever goes wrong with looking at the page now (a
      // payment window that closes itself) does not make it a failed step.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await new Promise((resolve) => setTimeout(resolve, 500));
          snapshot = await this.pageManager.snapshot(opts.activeSubtask);
          screenshotPath = await this.pageManager.takeScreenshot().catch(() => undefined);
          return;
        } catch (err) {
          logger.info(`Could not look at the page after sending: ${err instanceof Error ? err.message.split("\n")[0] : err}`);
        }
      }
    });
    if (violation.beforeAction) {
      if (action.action === "finish") return this.heldRequest(action) ?? { action, snapshot };
      if ("orbitId" in action && !sameElement(before, snapshot, action.orbitId)) {
        return { action, snapshot, error: "The page changed before this action could run. Look again." };
      }
      return this.run(action, snapshot, opts);
    }

    const result: StepResult = { action, snapshot, screenshotPath };
    const blocked = this.navigationGuard?.takeBlocked()[0];
    const after = this.guardrails.checkPostAction(action, snapshot, { before, approved: true, sent: true, allowedUrl: held!.url });
    const next = requests?.next;
    if (blocked) result.violation = new SafetyViolation("network", `${SENT} Stopped before loading what came next: ${blocked.reason}`, blocked.url, blocked.method);
    else if (next) result.violation = new SafetyViolation("request", next.reason, next.url, next.method, next.question);
    else if (!after.allowed) result.violation = new SafetyViolation("post-action", `${SENT} ${after.reason ?? "Post-action safety check failed."}`);
    if (result.violation) result.error = result.violation.message;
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

/** So that nobody orders again because the page after the order did not open. */
const SENT = "What you approved has been sent.";

/** What each action makes the browser do. Actions not listed only look, so the last one still counts. */
const PHASE: Partial<Record<AgentAction["action"], Phase>> = {
  navigate: "load", goBack: "load", goForward: "load", refresh: "load",
  click: "input", type: "input", press: "input", hover: "input", select: "input", uploadFile: "input", downloadFile: "input",
};

/** The URL as the browser will request it ("https://site.com" → "https://site.com/"), or undefined if it is not absolute. */
function absoluteUrl(url: string): string | undefined {
  try { return new URL(url).href; } catch { return undefined; }
}
