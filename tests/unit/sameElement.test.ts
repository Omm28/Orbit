import { describe, expect, it } from "vitest";
import { sameElement } from "../../src/agent/Agent";

const el = (orbitId: number, text: string) => ({ orbitId, tag: "button", text, visible: true, enabled: true });
const snap = (url: string, ...elements: ReturnType<typeof el>[]) => ({ url, title: "", elements });

describe("sameElement", () => {
  it("is true when the id still names the same element", () => {
    expect(sameElement(snap("u", el(0, "A"), el(1, "B")), snap("u", el(0, "A"), el(1, "B")), 1)).toBe(true);
  });

  it("is false when the id now names a different element, is gone, or the page changed", () => {
    expect(sameElement(snap("u", el(0, "A"), el(1, "B")), snap("u", el(0, "X"), el(1, "A")), 1)).toBe(false);
    expect(sameElement(snap("u", el(0, "A"), el(1, "B")), snap("u", el(0, "A")), 1)).toBe(false);
    expect(sameElement(snap("u", el(0, "A")), snap("v", el(0, "A")), 0)).toBe(false);
  });
});
