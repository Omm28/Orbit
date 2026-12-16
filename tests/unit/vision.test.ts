import { describe, expect, it } from "vitest";
import { visionReason } from "../../src/agent/Agent";
import { toOpenAIMessage } from "../../src/llm/OpenAI";

const el = { orbitId: 0, tag: "button", visible: true, enabled: true };
const snap = (url: string, n: number) => ({ url, title: "", elements: Array(n).fill(el) });

describe("visionReason", () => {
  it("asks for a screenshot when the page has no elements", () => {
    expect(visionReason(snap("https://x.test/", 0), 0)).toMatch(/no interactive elements/);
  });

  it("asks for a screenshot after two failed steps", () => {
    expect(visionReason(snap("https://x.test/", 5), 2)).toMatch(/last 2 steps failed/);
  });

  it("stays text-only otherwise, and on about:blank", () => {
    expect(visionReason(snap("https://x.test/", 5), 1)).toBeUndefined();
    expect(visionReason(snap("about:blank", 0), 0)).toBeUndefined();
  });
});

describe("OpenAI message format", () => {
  it("sends images as content parts with a data URL", () => {
    const msg = toOpenAIMessage({ role: "user", content: "look", images: [{ mimeType: "image/jpeg", data: "AAAA" }] });
    expect(msg).toEqual({
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
      ],
    });
  });

  it("keeps text-only messages as plain strings", () => {
    expect(toOpenAIMessage({ role: "system", content: "rules" })).toEqual({ role: "system", content: "rules" });
  });
});
