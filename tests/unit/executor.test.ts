import { describe, it, expect } from "vitest";
import { Executor } from "../../src/agent/Executor";
import { SafetyViolation } from "../../src/agent/SafetyViolation";
import { PageSnapshot } from "../../src/types";

const snapshot: PageSnapshot = {
  url: "https://en.wikipedia.org",
  title: "",
  elements: [{ orbitId: 0, tag: "button", text: "Delete account", enabled: true }],
};

// A blocked action must return before the page is touched, so any page
// access in these tests is a bug.
const untouchablePageManager = new Proxy({}, {
  get() { throw new Error("page manager must not be used for a blocked action"); },
}) as any;

describe("Executor pre-action guardrail", () => {
  it("returns a typed SafetyViolation instead of running the action", async () => {
    const result = await new Executor(untouchablePageManager).run({ action: "click", orbitId: 0 }, snapshot);

    expect(result.violation).toBeInstanceOf(SafetyViolation);
    expect(result.violation?.stage).toBe("pre-action");
    expect(result.error).toBe(result.violation?.message);
  });
});

describe("Executor after the action", () => {
  it("still reports success when only the screenshot fails", async () => {
    const after: PageSnapshot = { url: "https://en.wikipedia.org", title: "", elements: [] };
    const pageManager = {
      takeScreenshot: async () => { throw new Error("Protocol error (Page.captureScreenshot): Unable to capture screenshot"); },
      snapshot: async () => after,
    } as any;
    const result = await new Executor(pageManager).run({ action: "readPage" }, snapshot);

    expect(result.error).toBeUndefined();
    expect(result.screenshotPath).toBeUndefined();
    expect(result.snapshot).toBe(after);
  });

  it("checks where a failed action led, since it may have changed the page anyway", async () => {
    // The click times out, but the page has meanwhile gone to a checkout.
    const after: PageSnapshot = { url: "https://en.wikipedia.org/checkout", title: "", elements: [] };
    const pageManager = {
      getFrameForOrbitId: async () => ({ click: async () => { throw new Error("Timeout 10000ms exceeded."); } }),
      takeScreenshot: async () => "shot.png",
      snapshot: async () => after,
    } as any;
    const page: PageSnapshot = { url: "https://en.wikipedia.org", title: "", elements: [{ orbitId: 0, tag: "a", text: "Continue", enabled: true }] };
    const result = await new Executor(pageManager).run({ action: "click", orbitId: 0 }, page);

    expect(result.violation?.stage).toBe("post-action");
  });
});
