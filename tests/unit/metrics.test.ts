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
