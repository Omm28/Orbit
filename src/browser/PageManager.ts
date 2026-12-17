// ──────────────────────────────────────────────────
//  Orbit – Page manager
//  Pages and tabs, screenshots, and snapshots: the numbered element list
//  and page text the model sees.
// ──────────────────────────────────────────────────

import path from "path";
import fs from "fs";
import { Page, BrowserContext, Frame } from "playwright";
import { ChatImage, PageElement, PageSnapshot, TabInfo } from "../types";
import { logger } from "../utils/logger";

export class PageManager {
  /** Currently active page (the tab the agent interacts with). */
  private activePage:     Page | null = null;
  private screenshotDir:  string;
  private stepIndex = 0;

  /** Number of successful self-healing overlay dismissals this run. */
  public selfHealingCount = 0;

  constructor(private context: BrowserContext, screenshotDir: string) {
    this.screenshotDir = screenshotDir;
    fs.mkdirSync(screenshotDir, { recursive: true });

    // Track new popups / tabs opened by the page automatically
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
    for (const frame of page.frames()) {
      try {
        const exists = await frame.evaluate((id) => {
          function findEl(root: Document | ShadowRoot, idVal: string): Element | null {
            if (!root) return null;
            const match = root.querySelector(`[data-orbit-id="${idVal}"]`);
            if (match) return match;
            
            const all = root.querySelectorAll("*");
            for (const el of Array.from(all)) {
              if (el.shadowRoot) {
                const m = findEl(el.shadowRoot, idVal);
                if (m) return m;
              }
            }
            return null;
          }
          return !!findEl(document, String(id));
        }, orbitId);

        if (exists) return frame;
      } catch {
        // ignore cross-origin access errors
      }
    }
    return page.mainFrame();
  }

  async getPage(): Promise<Page> {
    // Use existing active page if still open
    if (this.activePage && !this.activePage.isClosed()) {
      return this.activePage;
    }
    // Fall back to the most recently opened page in the context
    const pages = this.context.pages();
    if (pages.length > 0) {
      this.activePage = pages[pages.length - 1];
      return this.activePage;
    }
    // Create a fresh page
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

  async takeScreenshot(): Promise<string> {
    await this.waitForStability();
    const page = await this.getPage();
    this.stepIndex++;
    const filename = `step-${String(this.stepIndex).padStart(3, "0")}.png`;
    const filepath  = path.join(this.screenshotDir, filename);
    await page.screenshot({ path: filepath, fullPage: false });
    logger.dim(`Screenshot saved → ${filepath}`);
    return filepath;
  }

  /** The visible viewport as a compact JPEG, for sending to a vision model. */
  async screenshotForModel(): Promise<ChatImage> {
    const page = await this.getPage();
    const buffer = await page.screenshot({ type: "jpeg", quality: 60, fullPage: false });
    return { mimeType: "image/jpeg", data: buffer.toString("base64") };
  }

  // ── Page snapshot: tags elements with data-orbit-id and lists them ──

  async snapshot(activeSubtask?: string): Promise<PageSnapshot> {
    await this.waitForStability();
    const page  = await this.getPage();
    const url   = page.url();
    const title = await page.title();

    // Inject data-orbit-id attributes and collect element metadata in one pass
    type RawEl = {
      orbitId:     number;
      tag:         string;
      text?:       string;
      placeholder?: string;
      ariaLabel?:  string;
      id?:         string;
      name?:       string;
      role?:       string;
      href?:       string;
      type?:       string;
      title?:      string;
      checked?:    boolean;
      visible:     boolean;
      enabled:     boolean;
      x?:          number;
      y?:          number;
      width?:      number;
      height?:     number;
    };

    const elements: PageElement[] = await page.evaluate((subtaskText?: string): RawEl[] => {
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

      // Score and sort elements by relevance if a subtask is active
      if (subtaskText) {
        const scoreElement = (el: Element, text: string): number => {
          let score = 0;
          const keywords = text.toLowerCase().split(/\s+/).filter(k => k.length > 2);
          if (keywords.length === 0) return 0;
          
          const e = el as HTMLElement;
          const inp = el as HTMLInputElement;
          const targetText = [
            e.innerText,
            el.getAttribute("aria-label"),
            inp.placeholder,
            el.id,
            inp.name,
            el.getAttribute("href")
          ].filter((t): t is string => typeof t === "string").map(t => t.toLowerCase()).join(" ");

          for (const keyword of keywords) {
            if (targetText.includes(keyword)) score += 10;
          }

          const subLower = text.toLowerCase();
          const isInput = subLower.includes("type") || subLower.includes("enter") || subLower.includes("fill") || subLower.includes("search");
          const isClick = subLower.includes("click") || subLower.includes("press") || subLower.includes("submit") || subLower.includes("go");

          const tagName = el.tagName.toLowerCase();
          if (isInput && (tagName === "input" || tagName === "textarea")) score += 5;
          if (isClick && (tagName === "button" || tagName === "a" || el.getAttribute("role") === "button")) score += 5;

          return score;
        };

        visibleNodes.sort((a, b) => scoreElement(b, subtaskText) - scoreElement(a, subtaskText));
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
          const val = !isToggle && (tagName === "input" || tagName === "textarea" || tagName === "select")
            ? (el as HTMLInputElement).value
            : undefined;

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
            visible:     true,
            enabled:     !isDisabled,
            x:           Math.floor(left),
            y:           Math.floor(top),
            width:       Math.floor(rect.width),
            height:      Math.floor(rect.height),
          };
        });
    }, activeSubtask);

    // Extract a cleaned representation of text visible in the viewport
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
