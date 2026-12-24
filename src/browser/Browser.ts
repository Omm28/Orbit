// ──────────────────────────────────────────────────
//  Orbit – Browser wrapper
// ──────────────────────────────────────────────────

import path from "path";
import fs   from "fs";
import { chromium, Browser as PlaywrightBrowser, BrowserContext, BrowserContextOptions, LaunchOptions } from "playwright";
import { logger } from "../utils/logger";

const BASE_CONTEXT_OPTIONS = {
  viewport:  { width: 1280, height: 800 },
  userAgent:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
    "AppleWebKit/537.36 (KHTML, like Gecko) " +
    "Chrome/124.0.0.0 Safari/537.36",
};

/** Playwright's own options, for a proxy, another language, a phone, or a saved sign-in (context.storageState). */
export interface BrowserOptions {
  launch?:  Omit<LaunchOptions, "headless">;
  context?: Omit<BrowserContextOptions, "serviceWorkers" | "recordVideo">;
}

export class Browser {
  private browser:  PlaywrightBrowser | null = null;
  private context:  BrowserContext    | null = null;
  private videoDir: string            | undefined;

  constructor(private readonly options: BrowserOptions = {}) {}

  private contextOptions(extra: BrowserContextOptions = {}): BrowserContextOptions {
    return {
      ...BASE_CONTEXT_OPTIONS, ...this.options.context, ...extra,
      ...(this.videoDir && { recordVideo: { dir: this.videoDir, size: { width: 1280, height: 800 } } }),
      // A service worker's own requests would go past the guards.
      serviceWorkers: "block",
    };
  }

  async launch(headless = false, videoDir?: string): Promise<void> {
    logger.info(`Launching browser (headless=${headless}) …`);
    this.browser  = await chromium.launch({ ...this.options.launch, headless });
    this.videoDir = videoDir;

    if (videoDir) {
      fs.mkdirSync(videoDir, { recursive: true });
      logger.dim(`[Recording] Video will be saved to: ${videoDir}`);
    }

    this.context = await this.browser.newContext(this.contextOptions());
    logger.success("Browser launched.");
  }

  getContext(): BrowserContext {
    if (!this.context) throw new Error("Browser not launched. Call launch() first.");
    return this.context;
  }

  getBrowser(): PlaywrightBrowser {
    if (!this.browser) throw new Error("Browser not launched. Call launch() first.");
    return this.browser;
  }

  async resetContext(storageState?: any): Promise<BrowserContext> {
    if (!this.browser) throw new Error("Browser not launched. Call launch() first.");
    if (this.context) {
      await this.context.close().catch(() => {});
    }
    this.context = await this.browser.newContext(this.contextOptions({ storageState }));
    return this.context;
  }

  async close(): Promise<void> {
    if (this.browser) {
      if (this.context) {
        await this.context.close().catch(() => {});
      }
      // A browser that already crashed or exited must not turn the end of a run into a failure.
      await this.browser.close().catch((err) => logger.warn(`Could not close the browser: ${err.message ?? err}`));
      this.browser = null;
      this.context = null;
      logger.info("Browser closed.");
    }
  }
}
