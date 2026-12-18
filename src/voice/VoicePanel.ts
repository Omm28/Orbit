// ──────────────────────────────────────────────────
//  Orbit – The voice window
//  A small Chromium app window of its own, apart from the browser the
//  agent drives: you say the task, see what was heard and fix it before
//  it runs, and answer the guardrails' questions by voice or by button.
// ──────────────────────────────────────────────────

import fs from "fs";
import os from "os";
import path from "path";
import { chromium, BrowserContext, Page } from "playwright";
import { PANEL_HTML } from "./panelPage";
import { Transcriber, spokenYes } from "./speech";
import { maskActive } from "../agent/secrets";
import { progress } from "../utils/logger";

// Never contacted: Playwright answers every request to it. localhost, so the
// page counts as secure and may ask for the microphone.
const ORIGIN = "http://localhost:47321";

type Submission =
  | { kind: "task"; task: string }
  | { kind: "answer"; approved: boolean; heard: string | null };

export interface VoicePanelOptions {
  transcribe: Transcriber;
  headless?:  boolean;
  /** Tests: a WAV file Chromium plays, on a loop, as the microphone instead of a real one. */
  fakeMicrophone?: string;
}

export class VoicePanel {
  private waiting?: { resolve: (s: Submission) => void; reject: (e: Error) => void };
  private closed = false;

  // page is public for tests and screenshots of the window.
  private constructor(private readonly context: BrowserContext, readonly page: Page, private readonly dir: string) {}

  static async open(options: VoicePanelOptions): Promise<VoicePanel> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-voice-"));
    const args = [`--app=${ORIGIN}/`, "--window-size=460,640"];
    if (options.fakeMicrophone) {
      args.push("--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${options.fakeMicrophone}`);
    }
    const context = await chromium.launchPersistentContext(dir, {
      // The full Chromium build: the default headless shell has no microphone at all.
      channel: "chromium", headless: options.headless ?? false, args, viewport: null,
    });
    await context.grantPermissions(["microphone"], { origin: ORIGIN });
    await context.route(`${ORIGIN}/**`, (route) => route.fulfill({ contentType: "text/html", body: PANEL_HTML }));

    const page = context.pages()[0] ?? await context.newPage();
    const panel = new VoicePanel(context, page, dir);
    await page.exposeFunction("orbitTranscribe", (audio: string) => options.transcribe(audio));
    await page.exposeFunction("orbitDecide", (heard: string) => spokenYes(heard));
    await page.exposeFunction("orbitSubmit", (s: Submission) => { const w = panel.waiting; panel.waiting = undefined; w?.resolve(s); });
    page.on("close", () => {
      panel.closed = true;
      panel.waiting?.reject(new Error("The voice window was closed."));
      panel.waiting = undefined;
    });
    // The app window opened before the route existed; load it again now.
    await page.goto(`${ORIGIN}/`);
    return panel;
  }

  private next(): Promise<Submission> {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error("The voice window was closed."));
      this.waiting = { resolve, reject };
    });
  }

  /** Asks for the task; resolves with it once the user presses Run (as heard, or as they corrected it). */
  async askTask(): Promise<string> {
    const answer = this.next();
    await this.page.evaluate(() => (window as any).orbitAskTask());
    const s = await answer;
    return s.kind === "task" ? s.task : "";
  }

  /**
   * Shows a guardrail's question and listens for the answer. Resolves true only for a
   * clear spoken yes or the Yes button; silence, doubt, No, or a closed
   * window are all no.
   */
  async approve(question: string): Promise<boolean> {
    const masked = maskActive(question);
    const answer = this.next();
    await this.page.evaluate((q) => (window as any).orbitAsk(q), masked).catch(() => undefined);
    const s = await answer.catch(() => undefined);
    if (!s || s.kind !== "answer") {
      progress.detail("Voice window closed: answering no.", "red");
      return false;
    }
    const how = s.heard === null ? (s.approved ? "pressed Yes" : "pressed No") : `heard "${maskActive(s.heard)}"`;
    progress.detail(`Voice: ${how} → ${s.approved ? "allowed once" : "refused"}`, s.approved ? undefined : "red");
    return s.approved;
  }

  /** Shows how the run ended. */
  async done(text: string): Promise<void> {
    if (this.closed) return;
    await this.page.evaluate((t) => (window as any).orbitDone(t), maskActive(text)).catch(() => undefined);
  }

  /** Waits until the window is closed by the user, or at most ms. */
  async waitForClose(ms: number): Promise<void> {
    if (this.closed) return;
    await this.page.waitForEvent("close", { timeout: ms }).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.context.close().catch(() => undefined);
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
