// ──────────────────────────────────────────────────
//  Orbit – Safety Guardrails
// ──────────────────────────────────────────────────
//
//  DESIGN OVERVIEW
//  ────────────────
//  Guardrails runs two distinct checks:
//
//  1. PRE-ACTION CHECK  (Guardrails.check)
//     Inspects the element the LLM wants to interact with before execution.
//     Scans text, aria-label, id, name, href for risky keyword matches and
//     validates navigation URLs against the policy domain allowlist.
//
//     Limitation: purely text-based. An icon-only button ("🗑" with no
//     aria-label) or an obfuscated action will slip through.
//
//  2. POST-ACTION CHECK  (Guardrails.checkPostAction)
//     Runs after a click/type executes, against the resulting DOM state.
//     Checks two things:
//       a) URL path pattern — does the new URL match known checkout/payment
//          path signatures (e.g. /checkout, /payment, /order/confirm)?
//       b) Visible page text — does the visible content contain phrases
//          that signal a risky transaction completed or is in progress
//          (e.g. "order confirmed", "payment processed", "account deleted")?
//
//     TRADEOFF: This is a heuristic, not a proof. It can:
//       - False-positive: block a legitimate page that happens to contain
//         the word "payment" in a neutral context (e.g. a help article).
//       - False-negative: miss a risky action on a heavily JS-rendered page
//         that hasn't flushed visible text by the time the check runs.
//
//     The choice to implement it as a post-action heuristic rather than
//     a strict allowlist reflects the agent's use case: it is designed to
//     operate on open-ended tasks against arbitrary pages, so a hard
//     allowlist would be too brittle. The heuristic adds a meaningful
//     second layer of defence against obfuscated risky actions without
//     requiring every page to be pre-catalogued.
//
// ──────────────────────────────────────────────────

import { AgentAction, PageElement, PageSnapshot } from "../types";
import fs from "fs";
import path from "path";
import { DEFAULT_POLICY, SafetyPolicy } from "./Policy";

export interface SafetyCheckResult {
  allowed: boolean;
  reason?: string;
}

export interface UploadCheckResult extends SafetyCheckResult {
  /** Absolute path of the file to upload, when allowed. */
  path?: string;
}

export class Guardrails {
  private readonly riskyUrlPatterns: RegExp[];
  private readonly allowedDomains: string[];
  private readonly keywordPatterns: { keyword: string; pattern: RegExp }[];

  constructor(private readonly policy: SafetyPolicy = DEFAULT_POLICY) {
    this.riskyUrlPatterns = policy.riskyUrlPatterns.map((p) => new RegExp(p, "i"));
    // Hostnames are case-insensitive; "GitHub.com" in a policy file must still match.
    this.allowedDomains = policy.allowedDomains.map((d) => d.trim().toLowerCase().replace(/^\.+|\.+$/g, ""));
    // Longest first, so a block names the most specific match ("buy now", not "buy").
    this.keywordPatterns = [...policy.riskyKeywords]
      .sort((a, b) => b.length - a.length)
      .map((keyword) => ({ keyword, pattern: keywordPattern(keyword) }));
  }

  /**
   * NAVIGATION CHECK
   * Decides whether the browser may load a URL. Used for the navigate action,
   * by NavigationGuard for every main-frame navigation (link clicks, redirects
   * started by scripts, popups), and after actions to catch anything that
   * got through.
   */
  checkNavigationUrl(url: string): SafetyCheckResult {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { allowed: false, reason: `Invalid URL: "${url}"` };
    }

    switch (parsed.protocol) {
      case "about:":
        return { allowed: true };
      case "file:":
        if (!this.policy.allowFileUrls) {
          return { allowed: false, reason: `file:// URLs are disabled by safety policy (allowFileUrls=false).` };
        }
        break;
      case "http:":
      case "https:": {
        const host = parsed.hostname.toLowerCase();
        const allowed = this.allowedDomains.some(
          (domain) => host === domain || host.endsWith("." + domain)
        );
        if (!allowed) {
          return {
            allowed: false,
            reason: `${host} is not on the allowlist (blocked by safety policy). Run again with --allow ${host}, or add it to allowedDomains in orbit.policy.json.`,
          };
        }
        break;
      }
      default:
        return { allowed: false, reason: `Navigation to "${parsed.protocol}" URLs is not allowed.` };
    }

    // Servers decode %63heckout to /checkout, so test the decoded form too.
    const forms = [url, decodeRepeatedly(url)];
    for (const pattern of this.riskyUrlPatterns) {
      if (forms.some((form) => pattern.test(form))) {
        return {
          allowed: false,
          reason: `URL "${url}" matches a risky path pattern (${pattern}).`,
        };
      }
    }

    return { allowed: true };
  }

  /**
   * UPLOAD CHECK
   * The model chooses the upload path, and page text can try to steer it, so
   * an unrestricted path would let a page ask for ~/.ssh/id_rsa. Uploads are
   * confined to the policy's uploadDir: the path is resolved inside it and
   * rejected if it (or a symlink in it) leads anywhere else.
   */
  checkUpload(filePath: string): UploadCheckResult {
    const root = path.resolve(this.policy.uploadDir);
    const candidate = path.resolve(root, filePath);

    let realRoot: string;
    let realFile: string;
    try {
      realRoot = fs.realpathSync(root);
      realFile = fs.realpathSync(candidate);
    } catch {
      return { allowed: false, reason: `Upload file "${filePath}" does not exist in the upload folder (${root}).` };
    }

    const relative = path.relative(realRoot, realFile);
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
      return { allowed: false, reason: `Upload path "${filePath}" is outside the upload folder (${root}).` };
    }
    if (!fs.statSync(realFile).isFile()) {
      return { allowed: false, reason: `Upload path "${filePath}" is not a file.` };
    }
    return { allowed: true, path: realFile };
  }

  /**
   * PRE-ACTION CHECK
   * Checks if an action is safe to execute given the current page snapshot.
   * Called before the action runs.
   */
  check(action: AgentAction, snapshot: PageSnapshot): SafetyCheckResult {
    // 1. Navigation checks
    if (action.action === "navigate") {
      const nav = this.checkNavigationUrl(action.url);
      if (!nav.allowed) return nav;
    }

    // 2. Uploads must come from the upload folder
    if (action.action === "uploadFile") {
      const upload = this.checkUpload(action.filePath);
      if (!upload.allowed) return upload;
    }

    // 3. Element action checks (click, type, press, select, hover, etc.)
    if ("orbitId" in action) {
      const element = snapshot.elements.find((el) => el.orbitId === action.orbitId);
      if (element) {
        const verdict = this.checkElement(element);
        if (!verdict.allowed) return verdict;
      }
    }

    return { allowed: true };
  }

  /**
   * ELEMENT CHECK
   * Blocks interaction with an element whose text, label or attributes
   * contain a risky keyword. Also used for clicks the agent makes on its
   * own, such as dismissing overlays.
   */
  checkElement(
    element: Pick<PageElement, "text" | "ariaLabel" | "placeholder" | "id" | "name" | "href"> &
      Partial<Pick<PageElement, "value" | "title">>,
  ): SafetyCheckResult {
    const fields = [
      element.text,
      element.value,   // <input type="submit" value="Place order"> has no text
      element.title,
      element.ariaLabel,
      element.placeholder,
      element.id,
      element.name,
      element.href ? decodeRepeatedly(element.href) : undefined,
    ]
      .filter((t): t is string => typeof t === "string");

    for (const field of fields) {
      const words = normalizeWords(field);
      for (const { keyword, pattern } of this.keywordPatterns) {
        if (pattern.test(words)) {
          return {
            allowed: false,
            reason: `"${clip(field)}" matches the risky keyword "${keyword}".`,
          };
        }
      }
    }
    return { allowed: true };
  }

  /**
   * POST-ACTION CHECK
   * Inspects the resulting DOM/URL state after a click or type action executes.
   * Detects risky outcomes that slipped past the pre-action check (e.g. obfuscated
   * icon-only buttons with no readable text/aria-label).
   * Called in Executor after the action completes and the fresh snapshot is taken.
   */
  checkPostAction(
    action: AgentAction,
    resultSnapshot: PageSnapshot,
    {
      before: beforeSnapshot,
      allowedUrl,
      approved,
    }: {
      /** The page before the action. Phrases it already showed are not the action's doing. */
      before?: PageSnapshot;
      /** A URL the user approved: landing exactly there is fine, a redirect elsewhere is not. */
      allowedUrl?: string;
      /** The user approved this action, so a confirmation phrase it causes is expected. */
      approved?: boolean;
    } = {},
  ): SafetyCheckResult {
    // Every action that can change what page we are on or what it did.
    // Scrolling, waiting and reading cannot, so they are not re-checked.
    const passive = new Set(["scroll", "waitForElement", "waitForText", "readPage", "finish"]);
    if (passive.has(action.action)) {
      return { allowed: true };
    }

    // 1. Resulting URL: allowlisted domain and no risky path. The network
    //    guard should already have stopped these; this catches anything it
    //    cannot see, such as server-side redirects.
    const url = resultSnapshot.url ?? "";
    // Chrome's error page is where a navigation the guard aborted ends up
    // (often the page's own redirect, not this action): nothing loaded, so
    // there is nothing risky to flag.
    const nothingLoaded = url.startsWith("chrome-error://");
    const nav = nothingLoaded || url === allowedUrl ? { allowed: true } : this.checkNavigationUrl(url);
    if (!nav.allowed) {
      return { allowed: false, reason: `After this action the browser is on ${clip(url, 80)}: ${nav.reason}` };
    }

    // 2. Confirmation phrases anywhere in the rendered page, not only the
    //    viewport the model sees, that the action made appear. A help page
    //    or article that already mentions "order placed" is not a purchase,
    //    so a phrase only counts if it shows up more often than before.
    if (approved) return { allowed: true };
    const textOf = (s?: PageSnapshot) => (s?.pageText ?? s?.textContent ?? "").toLowerCase();
    const afterText = textOf(resultSnapshot);
    const beforeText = beforeSnapshot && beforeSnapshot.url === resultSnapshot.url ? textOf(beforeSnapshot) : "";
    for (const phrase of this.policy.riskyConfirmationPhrases.map((p) => p.toLowerCase())) {
      if (countOccurrences(afterText, phrase) > countOccurrences(beforeText, phrase)) {
        return { allowed: false, reason: `The page now says "${phrase}", which looks like a completed transaction.` };
      }
    }

    return { allowed: true };
  }
}

function countOccurrences(text: string, phrase: string): number {
  let count = 0;
  for (let i = text.indexOf(phrase); i !== -1; i = text.indexOf(phrase, i + phrase.length)) count++;
  return count;
}

/**
 * Turns text, ids and URLs into space-separated lowercase words, so keyword
 * matching works on whole words: "deleteAccountBtn", "delete-account" and
 * "Delete Account" all become "delete account ...", while "border" or
 * "sortOrder" never match "order" as a substring.
 */
/** Shortens text for a message, on one line. */
function clip(text: string, max = 60): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

export function normalizeWords(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * A whole-word pattern for a keyword. Multi-word keywords allow up to two
 * words in between, so "delete account" also matches "Delete my account"
 * and "place order" matches "Place your order".
 */
export function keywordPattern(keyword: string): RegExp {
  const words = normalizeWords(keyword).split(" ").filter(Boolean);
  if (words.length === 0) return /(?!)/;
  return new RegExp(`(?:^| )${words.join("(?: [a-z0-9]+){0,2} ")}(?: |$)`);
}

/** Percent-decodes until stable (handles double encoding); leaves malformed input as is. */
function decodeRepeatedly(text: string): string {
  let current = text;
  for (let i = 0; i < 3; i++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return current;
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}
