// ──────────────────────────────────────────────────
//  Orbit – A guarded browser for someone else's agent
//  Starts Chromium with Orbit's guards on it and a DevTools address on
//  127.0.0.1 that another tool can drive it through.
// ──────────────────────────────────────────────────

import fs from "fs";
import os from "os";
import path from "path";
import { BrowserContext, chromium } from "playwright";
import { Guardrails } from "../agent/Guardrails";
import { SafetyPolicy } from "../agent/Policy";
import { NavigationGuard } from "../browser/NavigationGuard";
import { RequestGuard } from "./RequestGuard";

export interface GuardedBrowser {
  /** Where to connect: http://127.0.0.1:<port>. */
  endpoint: string;
  context:  BrowserContext;
  guard:    NavigationGuard & { requests: RequestGuard };
  close():  Promise<void>;
}

export async function openGuardedBrowser(policy: SafetyPolicy, options: { headless?: boolean } = {}): Promise<GuardedBrowser> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-guard-"));
  const context = await chromium.launchPersistentContext(profile, {
    headless: options.headless ?? false,
    viewport: null,
    // A service worker's own requests would go past the guards.
    serviceWorkers: "block",
    args: ["--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"],
  });
  const requests = new RequestGuard({ mode: policy.requests, allowRequests: policy.allowRequests, riskyKeywords: policy.riskyKeywords });
  const guard = new NavigationGuard(new Guardrails(policy), requests, { askAboutBlockedForms: false }) as GuardedBrowser["guard"];
  const close = async () => {
    await requests.close();
    await context.close().catch(() => undefined);
    // Chromium can hold its files for a moment after it exits.
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  try {
    await requests.watch(context.browser()!);
    await guard.install(context);
    return { endpoint: `http://127.0.0.1:${await debuggingPort(profile)}`, context, guard, close };
  } catch (err) {
    await close();
    throw err;
  }
}

/** Chromium writes the port it chose into its profile folder. */
async function debuggingPort(profile: string): Promise<number> {
  const file = path.join(profile, "DevToolsActivePort");
  for (let i = 0; i < 100; i++) {
    const port = fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8").split("\n")[0]) : 0;
    if (port > 0) return port;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Chromium did not open its DevTools port.");
}
