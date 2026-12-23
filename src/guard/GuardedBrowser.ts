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
  sweepProfiles();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), PROFILE_PREFIX));
  fs.writeFileSync(path.join(profile, OWNER_FILE), String(process.pid));
  // Chromium can hold its files for a moment after it exits.
  const removeProfile = () => fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  const context = await chromium.launchPersistentContext(profile, {
    headless: options.headless ?? false,
    viewport: null,
    // A service worker's own requests would go past the guards.
    serviceWorkers: "block",
    args: ["--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1"],
  }).catch((err) => { removeProfile(); throw err; });
  const requests = new RequestGuard({ mode: policy.requests, allowRequests: policy.allowRequests, riskyKeywords: policy.riskyKeywords });
  const guard = new NavigationGuard(new Guardrails(policy), requests, { askAboutBlockedForms: false, leaveDialogs: true }) as GuardedBrowser["guard"];
  const close = async () => {
    await requests.close();
    await context.close().catch(() => undefined);
    removeProfile();
  };
  try {
    await guard.watch(context.browser()!);
    await guard.install(context);
    return { endpoint: `http://127.0.0.1:${await debuggingPort(profile)}`, context, guard, close };
  } catch (err) {
    await close();
    throw err;
  }
}

const PROFILE_PREFIX = "orbit-guard-";
const OWNER_FILE = "orbit-owner";

/** Removes profiles of guards that were killed before they could. Only those that name a process that is gone. */
function sweepProfiles(): void {
  for (const name of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(PROFILE_PREFIX))) {
    const folder = path.join(os.tmpdir(), name);
    try {
      const owner = Number(fs.readFileSync(path.join(folder, OWNER_FILE), "utf8"));
      if (Number.isInteger(owner) && owner > 0 && !isRunning(owner)) fs.rmSync(folder, { recursive: true, force: true });
    } catch { /* not one of ours, or still in use */ }
  }
}

function isRunning(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === "EPERM"; }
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
