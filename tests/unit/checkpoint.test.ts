import { describe, it, expect } from "vitest";
import { CheckpointManager } from "../../src/agent/CheckpointManager";

// CheckpointManager only touches a few methods on its collaborators, so they
// are stubbed directly: no Playwright process is spawned.

function mockContext(storagePayload: object = {}) {
  return { storageState: async () => storagePayload } as any;
}

function mockPageManager(startUrl: string) {
  let url = startUrl;
  return {
    boundContext: null as unknown,
    updateContext(ctx: unknown) { this.boundContext = ctx; },
    async getPage() {
      return { goto: async (u: string) => { url = u; }, url: () => url };
    },
    async waitForStability() {},
    currentUrl: () => url,
  };
}

describe("CheckpointManager", () => {
  it("returns undefined when nothing has been saved", () => {
    expect(new CheckpointManager().getLastCheckpoint()).toBeUndefined();
  });

  it("saves the context storage state with title and URL", async () => {
    const mgr = new CheckpointManager();
    const state = { cookies: [{ name: "session", value: "abc123" }] };
    await mgr.saveCheckpoint(mockContext(state), "Fill in email", "https://app.com/signup");

    expect(mgr.getLastCheckpoint()).toEqual({
      subtaskTitle: "Fill in email",
      url: "https://app.com/signup",
      storageState: state,
    });
  });

  it("returns the most recent checkpoint", async () => {
    const mgr = new CheckpointManager();
    await mgr.saveCheckpoint(mockContext(), "Step 1 done", "https://app.com/step1");
    await mgr.saveCheckpoint(mockContext(), "Step 2 done", "https://app.com/step2");

    expect(mgr.getLastCheckpoint()?.subtaskTitle).toBe("Step 2 done");
  });

  it("replaces an existing checkpoint with the same title", async () => {
    const mgr = new CheckpointManager();
    await mgr.saveCheckpoint(mockContext({ v: "first" }), "Fill in email", "https://app.com/a");
    await mgr.saveCheckpoint(mockContext({ v: "second" }), "Fill in email", "https://app.com/b");

    expect(mgr.getLastCheckpoint()?.storageState).toEqual({ v: "second" });
  });

  it("restores by resetting the context with the saved state and navigating back", async () => {
    const mgr = new CheckpointManager();
    const saved = { cookies: [{ name: "tok", value: "secret" }] };
    await mgr.saveCheckpoint(mockContext(saved), "Login done", "https://app.com/dashboard");

    let receivedState: unknown;
    const newContext = mockContext();
    const browser = { resetContext: async (s: unknown) => { receivedState = s; return newContext; } };
    const pageManager = mockPageManager("https://app.com/");

    await mgr.restoreCheckpoint(browser as any, pageManager as any, mgr.getLastCheckpoint()!);

    expect(receivedState).toEqual(saved);
    expect(pageManager.boundContext).toBe(newContext);
    expect(pageManager.currentUrl()).toBe("https://app.com/dashboard");
  });

  it("prepares the new context (installs the guard) before loading the checkpoint URL", async () => {
    const mgr = new CheckpointManager();
    await mgr.saveCheckpoint(mockContext(), "Logged in", "https://app.com/dashboard");
    const events: string[] = [];
    const newContext = mockContext();
    const browser = { resetContext: async () => { events.push("reset"); return newContext; } };
    const pageManager = mockPageManager("https://app.com/");
    const realGetPage = pageManager.getPage.bind(pageManager);
    pageManager.getPage = async () => {
      const page = await realGetPage();
      return { ...page, goto: async (u: string) => { events.push(`goto ${u}`); await page.goto(u); } };
    };

    await mgr.restoreCheckpoint(browser as any, pageManager as any, mgr.getLastCheckpoint()!, async (ctx) => {
      expect(ctx).toBe(newContext);
      events.push("prepare");
    });
    expect(events).toEqual(["reset", "prepare", "goto https://app.com/dashboard"]);
  });

  it("discards a checkpoint so a failed restore is not retried", async () => {
    const mgr = new CheckpointManager();
    await mgr.saveCheckpoint(mockContext(), "A", "https://app.com/a");
    await mgr.saveCheckpoint(mockContext(), "B", "https://app.com/b");
    mgr.discard(mgr.getLastCheckpoint()!);
    expect(mgr.getLastCheckpoint()?.subtaskTitle).toBe("A");
  });
});
