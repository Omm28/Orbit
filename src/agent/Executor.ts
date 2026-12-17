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
import { readPage           } from "../tools/ReadPage";
import { switchTab          } from "../tools/SwitchTab";
import { logger             } from "../utils/logger";

export class Executor {
  private readonly downloadDir:      string;
  private readonly guardrails:       Guardrails;
  private readonly navigationGuard?: NavigationGuard;

  constructor(
    private readonly pageManager: PageManager,
    options: { downloadDir?: string; guardrails?: Guardrails; navigationGuard?: NavigationGuard } = {},
  ) {
    this.downloadDir     = options.downloadDir ?? "./downloads";
    this.guardrails      = options.guardrails ?? new Guardrails(loadPolicy());
    this.navigationGuard = options.navigationGuard;
  }

  /**
   * Runs one action. With approved=true (the user said yes to an action the
   * pre-action check blocked) the guardrails are skipped while the action
   * itself is dispatched, and for the post-action check. Navigations after
   * that (a redirect from the page it opened) are guarded again.
   */
  async run(
    action: AgentAction,
    currentSnapshot: PageSnapshot,
    opts: { approved?: boolean; activeSubtask?: string } = {},
  ): Promise<StepResult> {
    const approved = !!opts.approved;
    return this.execute(action, currentSnapshot, {
      checkBefore: !approved, checkAfter: !approved, bypassGuard: approved, activeSubtask: opts.activeSubtask,
    });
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
   */
  async allowNavigation(
    blocked: { url: string; method?: string },
    original: { action: AgentAction; snapshot: PageSnapshot },
    opts: { activeSubtask?: string } = {},
  ): Promise<StepResult> {
    const isGet = (blocked.method ?? "GET").toUpperCase() === "GET";
    const action: AgentAction = isGet ? { action: "navigate", url: blocked.url } : original.action;
    const snapshot = isGet ? { url: "", title: "", elements: [] } : original.snapshot;
    // No general bypass here: only this URL is let through.
    const run = () => this.execute(action, snapshot, {
      checkBefore: !isGet, checkAfter: true, bypassGuard: false, allowedUrl: blocked.url, activeSubtask: opts.activeSubtask,
    });
    return this.navigationGuard ? this.navigationGuard.allowingOnly(blocked.url, run) : run();
  }

  private async execute(
    action: AgentAction,
    currentSnapshot: PageSnapshot,
    { checkBefore, checkAfter, bypassGuard, allowedUrl, activeSubtask }: {
      checkBefore: boolean; checkAfter: boolean; bypassGuard: boolean; allowedUrl?: string; activeSubtask?: string;
    },
  ): Promise<StepResult> {
    const result: StepResult = { action };

    // Navigations blocked before this action started (a page's own timer
    // redirect, say) are not this action's doing; log and drop them so they
    // are not blamed on it.
    for (const stale of this.navigationGuard?.takeBlocked() ?? []) {
      logger.warn(`[NavigationGuard] The page tried to navigate to ${stale.url} on its own; it was blocked.`);
    }

    // Check Safety Guardrails before execution
    const safety = checkBefore ? this.guardrails.check(action, currentSnapshot) : { allowed: true } as const;
    if (!safety.allowed) {
      const violation = new SafetyViolation("pre-action", safety.reason ?? "Blocked by safety guardrail.");
      logger.warn(`Guardrails: ${violation.reason}`);
      return { action, error: violation.message, violation };
    }

    try {
      if (bypassGuard && this.navigationGuard) {
        await this.navigationGuard.withBypass(() => this.dispatch(action));
      } else {
        await this.dispatch(action);
      }
      if (action.action === "readPage") {
        result.snapshot = await readPage(this.pageManager);
      }

      // Take screenshot + fresh snapshot after every action
      result.screenshotPath = await this.pageManager.takeScreenshot();
      // Same subtask as the planner's snapshot, so elements keep the same
      // ranking and, where the page did not change, the same orbitIds.
      if (action.action !== "readPage") {
        result.snapshot = await this.pageManager.snapshot(activeSubtask);
      }

      // POST-ACTION GUARDRAIL: inspect resulting URL and page text for
      // risky outcomes that slipped past the pre-action check (e.g. obfuscated buttons)
      if (result.snapshot && checkAfter) {
        const postSafety = this.guardrails.checkPostAction(action, result.snapshot, { before: currentSnapshot, allowedUrl });
        if (!postSafety.allowed) {
          const violation = new SafetyViolation("post-action", postSafety.reason ?? "Post-action safety check failed.");
          logger.warn(`[Post-Action Guardrail] ${violation.reason}`);
          result.violation = violation;
          result.error = violation.message;
        }
      }

    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error(`Executor error: ${message}`);
      result.error = message;

      try {
        result.screenshotPath = await this.pageManager.takeScreenshot();
        result.snapshot = await this.pageManager.snapshot(activeSubtask);
      } catch { /* ignore secondary failures */ }
    }

    // NETWORK GUARD: navigations this action triggered that were blocked
    // before loading. Takes precedence over other errors (a blocked page.goto
    // also throws net::ERR_BLOCKED_BY_CLIENT).
    const blocked = this.navigationGuard?.takeBlocked() ?? [];
    if (blocked.length > 0) {
      const violation = new SafetyViolation("network", `Blocked navigation to ${blocked[0].url}. ${blocked[0].reason}`, blocked[0].url, blocked[0].method);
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
        await type(this.pageManager, action.orbitId, action.text);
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
