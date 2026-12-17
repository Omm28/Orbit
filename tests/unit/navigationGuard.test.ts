import { describe, it, expect } from "vitest";
import { Guardrails } from "../../src/agent/Guardrails";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { NavigationGuard } from "../../src/browser/NavigationGuard";

const guardrails = new Guardrails(DEFAULT_POLICY);

describe("Guardrails.checkNavigationUrl", () => {
  it.each([
    "https://en.wikipedia.org/wiki/TypeScript",
    "https://gist.github.com/",
    "about:blank",
    "file:///C:/Orbit/tests/evals/mock_pages/signup.html",
  ])("allows %s", (url) => {
    expect(guardrails.checkNavigationUrl(url).allowed).toBe(true);
  });

  it.each([
    ["off-allowlist domain", "https://malicious-website.example.org/"],
    ["lookalike domain", "https://github.com.evil.io/"],
    ["risky path on an allowed domain", "https://github.com/account/delete"],
    ["javascript: URL", "javascript:alert(1)"],
    ["garbage", "not a url"],
  ])("blocks %s", (_name, url) => {
    expect(guardrails.checkNavigationUrl(url).allowed).toBe(false);
  });
});

// Minimal stand-ins for Playwright's Route / Request / BrowserContext.
function fakeRequest(url: string, opts: { navigation?: boolean; mainFrame?: boolean } = {}) {
  const { navigation = true, mainFrame = true } = opts;
  return {
    url: () => url,
    method: () => "GET",
    isNavigationRequest: () => navigation,
    frame: () => ({ parentFrame: () => (mainFrame ? null : {}) }),
  };
}

async function route(guard: NavigationGuard, request: ReturnType<typeof fakeRequest>) {
  let handler: any;
  await guard.install({ route: async (_p: string, h: any) => { handler = h; } } as any);
  const outcome: string[] = [];
  await handler(
    { fallback: async () => outcome.push("continue"), abort: async () => outcome.push("abort") },
    request,
  );
  return outcome[0];
}

describe("NavigationGuard", () => {
  it("lets allowed main-frame navigations through", async () => {
    const guard = new NavigationGuard(guardrails);
    expect(await route(guard, fakeRequest("https://en.wikipedia.org/"))).toBe("continue");
    expect(guard.takeBlocked()).toEqual([]);
  });

  it("aborts a blocked main-frame navigation and records it once", async () => {
    const guard = new NavigationGuard(guardrails);
    expect(await route(guard, fakeRequest("https://example.com/delete-account"))).toBe("abort");
    expect(guard.takeBlocked()).toHaveLength(1);
    expect(guard.takeBlocked()).toEqual([]);
  });

  it("ignores sub-resources and iframe navigations", async () => {
    const guard = new NavigationGuard(guardrails);
    expect(await route(guard, fakeRequest("https://cdn.example.com/x.js", { navigation: false }))).toBe("continue");
    expect(await route(guard, fakeRequest("https://ads.example.com/", { mainFrame: false }))).toBe("continue");
  });

  it("lets a blocked navigation through only inside withBypass", async () => {
    const guard = new NavigationGuard(guardrails);
    let handler: any;
    await guard.install({ route: async (_p: string, h: any) => { handler = h; } } as any);
    const outcomes: string[] = [];
    const routeObj = { fallback: async () => outcomes.push("continue"), abort: async () => outcomes.push("abort") };
    const request = fakeRequest("https://example.com/checkout");

    await guard.withBypass(() => handler(routeObj, request));
    await handler(routeObj, request);

    expect(outcomes).toEqual(["continue", "abort"]);
  });
});
