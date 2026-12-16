// ──────────────────────────────────────────────────
//  Orbit – Executor  (Phase 2 + Phase 3)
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
   * Runs one action. With approved=true (the user said yes to a blocked
   * action) the guardrails are skipped for this action only, including the
   * navigation it causes and the post-action check.
   */
  async run(
    action: AgentAction,
    currentSnapshot: PageSnapshot,
    opts: { approved?: boolean; activeSubtask?: string } = {},
  ): Promise<StepResult> {
    if (opts.approved && this.navigationGuard) {
      return this.navigationGuard.withBypass(() => this.execute(action, currentSnapshot, true, opts.activeSubtask));
    }
    return this.execute(action, currentSnapshot, !!opts.approved, opts.activeSubtask);
  }

  private async execute(action: AgentAction, currentSnapshot: PageSnapshot, approved: boolean, activeSubtask?: string): Promise<StepResult> {
    const result: StepResult = { action };

    // Check Safety Guardrails before execution
    const safety = approved ? { allowed: true } as const : this.guardrails.check(action, currentSnapshot);
    if (!safety.allowed) {
      const violation = new SafetyViolation("pre-action", safety.reason ?? "Blocked by safety guardrail.");
      logger.warn(`Guardrails: ${violation.reason}`);
      return { action, error: violation.message, violation };
    }

    try {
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
          result.snapshot = await readPage(this.pageManager);
          break;

        // ── Tab switching ───────────────────────────
        case "switchTab":
          await switchTab(this.pageManager, action.tabId);
          break;

        // ── Finish ───────────────────────────────────
        case "finish":
          logger.success(`Agent finished. Reason: ${action.reason ?? "(none)"}`);
          return result;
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
      if (result.snapshot && !approved) {
        const postSafety = this.guardrails.checkPostAction(action, result.snapshot);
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
      const violation = new SafetyViolation("network", `Blocked navigation to ${blocked[0].url}. ${blocked[0].reason}`);
      result.violation = violation;
      result.error = violation.message;
    }

    return result;
  }
}
