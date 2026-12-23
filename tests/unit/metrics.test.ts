import { describe, expect, it } from "vitest";
import { MetricsTracker } from "../../src/utils/metrics";

describe("MetricsTracker token counting", () => {
  it("uses provider-reported token counts when given", () => {
    const m = new MetricsTracker();
    m.recordLlmCall("x".repeat(4000), "y".repeat(400), { inputTokens: 1234, outputTokens: 56 });
    const s = m.summary(1, 0);

    expect(s.promptTokens).toBe(1234);
    expect(s.completionTokens).toBe(56);
    expect(s.tokensEstimated).toBe(false);
  });

  it("falls back to a 4-characters-per-token estimate and says so", () => {
    const m = new MetricsTracker();
    m.recordLlmCall("x".repeat(4000), "y".repeat(400));
    const s = m.summary(1, 0);

    expect(s.promptTokens).toBe(1000);
    expect(s.completionTokens).toBe(100);
    expect(s.tokensEstimated).toBe(true);
  });

  it("marks a run as estimated if any single call was estimated", () => {
    const m = new MetricsTracker();
    m.recordLlmCall("a", "b", { inputTokens: 10, outputTokens: 1 });
    m.recordLlmCall("x".repeat(40), "y".repeat(4));
    const s = m.summary(2, 0);

    expect(s.promptTokens).toBe(20);
    expect(s.tokensEstimated).toBe(true);
  });
});

describe("formatCost", () => {
  it("shows nothing as $0, small amounts to two significant digits, and cents above that", async () => {
    const { formatCost } = await import("../../src/utils/metrics");
    expect(formatCost(0)).toBe("$0");
    expect(formatCost(0.000423)).toBe("$0.00042");
    expect(formatCost(0.1934)).toBe("$0.19");
  });
});

describe("MetricsTracker cost", () => {
  it("prices each call at its own model's rate", () => {
    const m = new MetricsTracker();
    m.recordLlmCall("", "", { inputTokens: 1_000_000, outputTokens: 0 }, { input: 0.25, output: 1.5 });
    m.recordLlmCall("", "", { inputTokens: 0, outputTokens: 1_000_000 }, { input: 0, output: 0 });
    expect(m.summary(1, 0).costUsd).toBeCloseTo(0.25);
  });

  it("gives no cost, rather than a made-up one, when a model's price is unknown", () => {
    const m = new MetricsTracker();
    m.recordLlmCall("", "", { inputTokens: 10, outputTokens: 1 }, { input: 0.25, output: 1.5 });
    m.recordLlmCall("", "", { inputTokens: 10, outputTokens: 1 });
    expect(m.summary(1, 0).costUsd).toBeUndefined();
  });

  it("marks a cost from estimated token counts with ~", async () => {
    const { formatCost } = await import("../../src/utils/metrics");
    expect(formatCost(0.00042, true)).toBe("~$0.00042");
    expect(formatCost(0, true)).toBe("$0");
  });
});
