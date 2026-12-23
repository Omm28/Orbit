// ──────────────────────────────────────────────────
//  Orbit – Page manager
//  Pages and tabs, screenshots, and snapshots: the numbered element list
//  and page text the model sees.
// ──────────────────────────────────────────────────

import path from "path";
import fs from "fs";
import { Page, BrowserContext, Frame } from "playwright";
import { ChatImage, PageElement, PageSnapshot, TabInfo, orbitSelector } from "../types";
import { logger } from "../utils/logger";
import { Secrets } from "../agent/secrets";
import { within } from "../utils/limit";

/** Reading a page takes well under a second. One that has not answered by now is stuck in its own script. */
const PAGE_LIMIT_MS = 30_000;
const NO_ANSWER = `The page did not answer for ${PAGE_LIMIT_MS / 1000} s. It may be stuck in a loop.`;

export class PageManager {
  /** Currently active page (the tab the agent interacts with). */
  private activePage:     Page | null = null;
  private screenshotDir:  string;
  private stepIndex = 0;

  /** Number of successful self-healing overlay dismissals this run. */
  public selfHealingCount = 0;

  constructor(private context: BrowserContext, screenshotDir: string, private readonly secrets = Secrets.none()) {
    this.screenshotDir = screenshotDir;
    fs.mkdirSync(screenshotDir, { recursive: true });

    this.context.on("page", (newPage) => {
      logger.info(`[PageManager] New tab opened: ${newPage.url() || "(loading…)"}`);
      newPage.once("load", () => {
        logger.info(`[PageManager] New tab loaded: ${newPage.url()}`);
      });
    });
  }

  updateContext(newContext: BrowserContext): void {
    this.context    = newContext;
    this.activePage = null;
  }

  async getFrameForOrbitId(orbitId: number): Promise<Frame> {
    const page = await this.getPage();
    // Playwright's CSS engine already looks inside open shadow roots.
    for (const frame of page.frames()) {
      if (await within(frame.locator(orbitSelector(orbitId)).count(), PAGE_LIMIT_MS, NO_ANSWER).catch(() => 0)) return frame;
    }
    return page.mainFrame();
  }

  async getPage(): Promise<Page> {
    if (this.activePage && !this.activePage.isClosed()) {
      return this.activePage;
    }
    // The active tab was closed: use the newest one.
    const pages = this.context.pages();
    if (pages.length > 0) {
      this.activePage = pages[pages.length - 1];
      return this.activePage;
    }
    this.activePage = await this.context.newPage();
    return this.activePage;
  }

  /**
   * Switches the active tab to the given index (0-based).
   * The next snapshot / interaction will target this tab.
   */
  async switchTab(tabId: number): Promise<void> {
    const pages = this.context.pages();
    if (tabId < 0 || tabId >= pages.length) {
      throw new Error(
        `switchTab: tab ${tabId} does not exist. ${pages.length} tab(s) currently open.`
      );
    }
    this.activePage = pages[tabId];
    await this.activePage.bringToFront();
    logger.info(`[PageManager] Switched to tab ${tabId}: ${this.activePage.url()}`);
  }

  // ── Stability ──────────────────────────────────

  async waitForStability(): Promise<void> {
    const page = await this.getPage();
    try {
      // Wait for page loading to settle, max 3 seconds
      await Promise.race([
        page.waitForLoadState("domcontentloaded", { timeout: 3000 }),
        page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    } catch {
      // Ignore errors from context destruction/navigation
    }
  }

  // ── Screenshot ──────────────────────────────────

  /** Saves the visible page; with an orbitId, that element is outlined in the picture. */
  async takeScreenshot(outlineOrbitId?: number): Promise<string> {
    return within(this.shoot(outlineOrbitId), PAGE_LIMIT_MS, NO_ANSWER);
  }

  private async shoot(outlineOrbitId?: number): Promise<string> {
    await this.waitForStability();
    const page = await this.getPage();
    this.stepIndex++;
    const filename = `step-${String(this.stepIndex).padStart(3, "0")}.png`;
    const filepath  = path.join(this.screenshotDir, filename);
    const target = outlineOrbitId === undefined ? undefined : page.locator(orbitSelector(outlineOrbitId)).first();
    // Best effort: an element in a cross-origin frame cannot be styled, and the picture is still useful.
    const previous = await target?.evaluate((el: HTMLElement) => {
      const before = el.style.cssText;
      el.style.outline = "5px solid #e5484d";
      el.style.outlineOffset = "4px";
      return before;
    }, undefined, { timeout: 1000 }).catch(() => undefined);
    try {
      await this.withSecretsHidden(page, () => page.screenshot({ path: filepath, fullPage: false }));
    } finally {
      if (previous !== undefined) await target?.evaluate((el: HTMLElement, css: string) => { el.style.cssText = css; }, previous, { timeout: 1000 }).catch(() => undefined);
    }
    logger.dim(`Screenshot saved → ${filepath}`);
    return filepath;
  }

  /**
   * Takes a picture with every secret value hidden, in every frame and open
   * shadow root: a field holding one is drawn as dots, and text showing one
   * is swapped for dots. The page is put back straight after the picture.
   */
  private async withSecretsHidden<T>(page: Page, shoot: () => Promise<T>): Promise<T> {
    const values = this.secrets.values();
    if (!values.length) return shoot();
    const frames = page.frames();
    // Best effort per frame: a frame that is gone or still loading has nothing on screen to hide.
    await Promise.all(frames.map((f) => f.evaluate(hideSecretsInPage, values).catch(() => undefined)));
    try {
      return await shoot();
    } finally {
      await Promise.all(frames.map((f) => f.evaluate(restoreSecretsInPage).catch(() => undefined)));
    }
  }

  /** The visible viewport as a compact JPEG, for sending to a vision model. */
  async screenshotForModel(): Promise<ChatImage> {
    const page = await this.getPage();
    const buffer = await within(this.withSecretsHidden(page, () => page.screenshot({ type: "jpeg", quality: 60, fullPage: false })), PAGE_LIMIT_MS, NO_ANSWER);
    return { mimeType: "image/jpeg", data: buffer.toString("base64") };
  }

  // ── Page snapshot: tags elements with data-orbit-id and lists them ──

  async snapshot(activeSubtask?: string): Promise<PageSnapshot> {
    return within(this.readPage(activeSubtask), PAGE_LIMIT_MS, NO_ANSWER);
  }

  private async readPage(activeSubtask?: string): Promise<PageSnapshot> {
    await this.waitForStability();
    const page  = await this.getPage();
    const url   = page.url();
    const title = await page.title();

    // Number the elements (data-orbit-id) and collect what the model sees, in one pass.
    const elements: PageElement[] = await page.evaluate((subtaskText?: string): PageElement[] => {
      const SELECTORS =
        "a, button, input, textarea, select, [role='button'], [role='link'], " +
        "[role='menuitem'], [role='option'], [role='tab'], [role='checkbox'], " +
        "[role='radio'], [tabindex]:not([tabindex='-1'])";

      // A Set keeps insertion order and makes the duplicate check O(1);
      // list.includes() made collection O(n²) on element-heavy pages.
      function collectElements(root: Document | ShadowRoot, found: Set<Element>) {
        if (!root) return;
        // Remove ids from the previous snapshot in this root first. Doing it
        // per root matters: a stale id left inside a shadow root or iframe
        // would make a later click on that id hit an element the guardrails
        // never checked.
        root.querySelectorAll("[data-orbit-id]").forEach((el) => el.removeAttribute("data-orbit-id"));
        const matches = root.querySelectorAll(SELECTORS);
        matches.forEach((el) => {
          found.add(el);
        });

        const all = root.querySelectorAll("*");
        all.forEach((el) => {
          if (el.shadowRoot) {
            collectElements(el.shadowRoot, found);
          }
        });

        const iframes = root.querySelectorAll("iframe");
        iframes.forEach((iframe) => {
          try {
            if (iframe.contentDocument) {
              collectElements(iframe.contentDocument, found);
            }
          } catch {
            // cross-origin iframe
          }
        });
      }

      const found = new Set<Element>();
      collectElements(document, found);
      const nodes = Array.from(found);

      // Filter visible elements and calculate layout coordinates
      const visibleNodes = nodes.filter((el) => {
        const rect  = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.visibility !== "hidden" &&
          style.display !== "none" &&
          style.opacity !== "0"
        );
      });

      // Put the elements that match the active subtask first. Each element
      // is scored once (innerText forces layout, so not inside the sort).
      if (subtaskText) {
        const sub = subtaskText.toLowerCase();
        const keywords = sub.split(/\s+/).filter((k) => k.length > 2);
        const wantsInput = ["type", "enter", "fill", "search"].some((w) => sub.includes(w));
        const wantsClick = ["click", "press", "submit", "go"].some((w) => sub.includes(w));
        const scoreOf = (el: Element): number => {
          if (keywords.length === 0) return 0;
          const inp = el as HTMLInputElement;
          const haystack = [(el as HTMLElement).innerText, el.getAttribute("aria-label"), inp.placeholder, el.id, inp.name, el.getAttribute("href")]
            .filter((t): t is string => typeof t === "string").join(" ").toLowerCase();
          let score = keywords.filter((k) => haystack.includes(k)).length * 10;
          const tag = el.tagName.toLowerCase();
          if (wantsInput && (tag === "input" || tag === "textarea")) score += 5;
          if (wantsClick && (tag === "button" || tag === "a" || el.getAttribute("role") === "button")) score += 5;
          return score;
        };
        const score = new Map(visibleNodes.map((el) => [el, scoreOf(el)]));
        visibleNodes.sort((a, b) => score.get(b)! - score.get(a)!);
      }

      let idCounter = 0;

      return visibleNodes
        .slice(0, 80)  // cap to avoid huge prompts
        .map((el) => {
          const orbitId = idCounter++;
          (el as HTMLElement).setAttribute("data-orbit-id", String(orbitId));

          const e   = el as HTMLElement;
          const inp = el as HTMLInputElement;
          const anc = el as HTMLAnchorElement;

          const isDisabled =
            (inp as unknown as HTMLButtonElement).disabled ||
            el.getAttribute("aria-disabled") === "true";

          const tagName = el.tagName.toLowerCase();
          const role = el.getAttribute("role");
          const isToggle = (tagName === "input" && (inp.type === "checkbox" || inp.type === "radio"))
            || role === "checkbox" || role === "radio" || role === "switch";
          // A checkbox's value is just "on"; what the model needs is whether it is ticked.
          const checked = !isToggle ? undefined
            : tagName === "input" ? inp.checked
            : el.getAttribute("aria-checked") === "true";
          const rawVal = !isToggle && (tagName === "input" || tagName === "textarea" || tagName === "select")
            ? (el as HTMLInputElement).value
            : undefined;
          // A password never leaves the browser: the model, trace and terminal
          // only learn that the field is filled.
          const val = tagName === "input" && inp.type === "password" ? (rawVal ? "••••••" : undefined) : rawVal;

          // Enter in a field submits its form, so the form's submit buttons
          // and its target count as what this field can do.
          let formSubmits: PageElement["formSubmits"];
          const form = (el as HTMLInputElement).form;
          if (form && tagName !== "textarea" && tagName !== "button" && !(tagName === "input" && ["submit", "image", "button", "reset"].includes(inp.type))) {
            const attr = (c: Element, n: string) => c.getAttribute(n) || undefined;
            formSubmits = Array.from(form.querySelectorAll("button:not([type=button]):not([type=reset]), input[type=submit], input[type=image]"))
              .map((c) => ({
                text: ((c as HTMLElement).innerText || c.textContent || "").trim().substring(0, 500) || undefined,
                value: (c as HTMLInputElement).value || undefined,
                ariaLabel: attr(c, "aria-label"), title: attr(c, "title"), id: c.id || undefined, name: attr(c, "name"),
              }));
            // Not form.action: a field named "action" would answer instead.
            const target = form.getAttribute("action");
            if (target) formSubmits.push({ href: new URL(target, el.ownerDocument.baseURI).href.substring(0, 500) });
            if (!formSubmits.length) formSubmits = undefined;
          }

          // Calculate absolute coordinates compensating for same-origin iframes
          let rect = el.getBoundingClientRect();
          let left = rect.left;
          let top = rect.top;

          let currentDoc = el.ownerDocument;
          while (currentDoc !== document) {
            const win = currentDoc.defaultView;
            if (!win) break;
            const iframe = win.frameElement;
            if (!iframe) break;
            const iframeRect = iframe.getBoundingClientRect();
            left += iframeRect.left;
            top += iframeRect.top;
            currentDoc = iframe.ownerDocument;
          }

          return {
            orbitId,
            tag:         tagName,
            // Kept long enough for the guardrails to see the whole label;
            // the prompt shortens it.
            text:        (e.innerText || e.textContent || "").trim().substring(0, 500) || undefined,
            value:       val || undefined,
            placeholder: inp.placeholder || undefined,
            ariaLabel:   el.getAttribute("aria-label") || undefined,
            id:          el.id || undefined,
            name:        inp.name || undefined,
            role:        el.getAttribute("role") || undefined,
            href:        anc.href ? anc.href.substring(0, 500) : undefined,
            type:        inp.type || undefined,
            title:       el.getAttribute("title") || undefined,
            checked,
            formSubmits,
            enabled:     !isDisabled,
            x:           Math.floor(left),
            y:           Math.floor(top),
            width:       Math.floor(rect.width),
            height:      Math.floor(rect.height),
          };
        });
    }, activeSubtask);

    // Text for the model (what is in the viewport) and for the post-action
    // guardrail (all rendered text, so a confirmation further down the page,
    // in a web component or in an iframe is still seen). Both include open
    // shadow roots and same-origin iframes.
    const { textContent, pageText } = await page.evaluate((): { textContent: string; pageText: string } => {
      const viewHeight = window.innerHeight || document.documentElement.clientHeight;
      const viewWidth = window.innerWidth || document.documentElement.clientWidth;
      const SKIP = new Set(["script", "style", "noscript", "iframe", "svg", "template"]);

      const inViewport: string[] = [];
      const everywhere: string[] = [];

      // Checks the element and its ancestors: display is not inherited, so a
      // <p> inside a display:none container has display "block" itself.
      function rendered(el: Element): boolean {
        return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      }

      // offset: position of this document's viewport inside the top page (for iframes)
      function walk(root: Document | ShadowRoot | Element, offset: { x: number; y: number }) {
        // nodeType, not instanceof: an iframe's document comes from another realm.
        const isDoc = root.nodeType === Node.DOCUMENT_NODE;
        const doc = isDoc ? (root as Document) : root.ownerDocument!;
        const start = isDoc ? (root as Document).body : root;
        if (!start) return;
        const walker = doc.createTreeWalker(start, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
        let node: Node | null = walker.currentNode;
        while (node) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            const el = node as Element;
            if (el.shadowRoot) walk(el.shadowRoot, offset);
            if (el.tagName === "IFRAME") {
              try {
                const inner = (el as HTMLIFrameElement).contentDocument;
                const r = el.getBoundingClientRect();
                if (inner) walk(inner, { x: offset.x + r.left, y: offset.y + r.top });
              } catch { /* cross-origin */ }
            }
          } else {
            const parent = node.parentElement;
            const txt = node.textContent?.trim();
            if (txt && parent && !SKIP.has(parent.tagName.toLowerCase()) && rendered(parent)) {
              everywhere.push(txt);
              const r = parent.getBoundingClientRect();
              const top = r.top + offset.y, left = r.left + offset.x;
              if (top + r.height > 0 && top < viewHeight && left + r.width > 0 && left < viewWidth) inViewport.push(txt);
            }
          }
          node = walker.nextNode();
        }
      }
      walk(document, { x: 0, y: 0 });

      const tidy = (parts: string[], max: number) => parts.join(" ").replace(/\s+/g, " ").trim().substring(0, max);
      return { textContent: tidy(inViewport, 3500), pageText: tidy(everywhere, 50_000) };
    }).catch(() => ({ textContent: "", pageText: "" }));
    
    // Compile tab metadata for all open pages in the context
    const allPages = this.context.pages();
    const tabs: TabInfo[] = await Promise.all(
      allPages.map(async (p, i) => ({
        tabId:    i,
        url:      p.url(),
        title:    p.isClosed() ? "(closed)" : await p.title().catch(() => "(unknown)"),
        isActive: p === page,
      }))
    );

    return { url, title, elements, textContent, pageText, tabs };
  }
}

// ── Run inside the page by withSecretsHidden; they must not use anything outside themselves ──

function hideSecretsInPage(values: string[]): void {
  const w = window as any;
  const undo: Array<() => void> = (w.__orbitSecretUndo = []);
  const holds = (text: string | null) => !!text && values.some((v) => text.includes(v));
  const visit = (root: Document | ShadowRoot) => {
    for (const el of Array.from(root.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea"))) {
      if (!holds(el.value)) continue;
      const before = el.style.getPropertyValue("-webkit-text-security");
      const priority = el.style.getPropertyPriority("-webkit-text-security");
      // "important" inline: a page rule marked !important would otherwise still win.
      el.style.setProperty("-webkit-text-security", "disc", "important");
      undo.push(() => el.style.setProperty("-webkit-text-security", before, priority));
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const before = node.nodeValue;
      if (!holds(before)) continue;
      let after = before!;
      for (const v of values) after = after.split(v).join("••••••");
      const text = node;
      text.nodeValue = after;
      undo.push(() => { text.nodeValue = before; });
    }
    for (const el of Array.from(root.querySelectorAll("*"))) if (el.shadowRoot) visit(el.shadowRoot);
  };
  visit(document);
  // A value split across elements (<b>abc</b>def) is in no single text node:
  // blur the smallest element whose text still holds it whole.
  const all = Array.from(document.querySelectorAll<HTMLElement>("body *"));
  for (const el of all) {
    if (!holds(el.innerText) || Array.from(el.children).some((c) => holds((c as HTMLElement).innerText))) continue;
    const before = el.style.getPropertyValue("filter");
    const priority = el.style.getPropertyPriority("filter");
    el.style.setProperty("filter", "blur(6px)", "important");
    undo.push(() => el.style.setProperty("filter", before, priority));
  }
}

function restoreSecretsInPage(): void {
  const w = window as any;
  for (const undo of w.__orbitSecretUndo ?? []) undo();
  delete w.__orbitSecretUndo;
}
