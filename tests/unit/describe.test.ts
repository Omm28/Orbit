import { describe, expect, it } from "vitest";
import { actionPhrase, describeAction, redact } from "../../src/agent/describe";
import { PageSnapshot } from "../../src/types";

const snapshot: PageSnapshot = {
  url: "https://x.test/", title: "", elements: [
    { orbitId: 0, tag: "input", type: "text", placeholder: "Search products", enabled: true },
    { orbitId: 1, tag: "input", type: "password", placeholder: "Password", enabled: true },
    { orbitId: 4, tag: "button", text: "  Buy\n now ", enabled: true },
  ],
};

describe("describeAction", () => {
  it("names the element by what a person sees, not its JSON", () => {
    expect(describeAction({ action: "click", orbitId: 4 }, snapshot)).toBe('click [4] "Buy now"');
    expect(describeAction({ action: "type", orbitId: 0, text: "laptop" }, snapshot)).toBe('type "laptop" into [0] "Search products"');
    expect(describeAction({ action: "click", orbitId: 9 }, snapshot)).toBe("click [9]");
    expect(describeAction({ action: "navigate", url: "https://x.test/a" })).toBe("open https://x.test/a");
  });

  it("never shows text typed into a password field", () => {
    expect(describeAction({ action: "type", orbitId: 1, text: "hunter2" }, snapshot)).not.toContain("hunter2");
    expect(redact({ action: "type", orbitId: 1, text: "hunter2" }, snapshot)).toEqual({ action: "type", orbitId: 1, text: "••••••" });
    expect(redact({ action: "type", orbitId: 0, text: "laptop" }, snapshot)).toEqual({ action: "type", orbitId: 0, text: "laptop" });
  });

  it("words an approval question", () => {
    expect(actionPhrase({ action: "click", orbitId: 4 }, snapshot)).toBe('clicking "Buy now"');
  });
});
