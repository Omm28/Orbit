import { describe, it, expect } from "vitest";
import { AgentActionSchema } from "../../src/types";

const parses = (raw: unknown) => AgentActionSchema.safeParse(raw).success;

describe("AgentActionSchema", () => {
  describe("accepts valid actions", () => {
    it.each([
      ["navigate", { action: "navigate", url: "https://wikipedia.org" }],
      ["click", { action: "click", orbitId: 42 }],
      ["type", { action: "type", orbitId: 10, text: "Hello World" }],
      ["switchTab", { action: "switchTab", tabId: 2 }],
      ["scroll", { action: "scroll", direction: "down", amount: 500 }],
      ["finish with reason", { action: "finish", reason: "Task complete" }],
      ["finish without reason", { action: "finish" }],
      ["finish with an answer", { action: "finish", answer: "$1,299.00", reason: "Read from table" }],
      ["readPage", { action: "readPage" }],
    ])("%s", (_name, raw) => {
      expect(parses(raw)).toBe(true);
    });
  });

  it("a wait is at most a minute, whatever the model asks for", () => {
    expect(AgentActionSchema.parse({ action: "waitForText", text: "x", timeout: 1e9 })).toMatchObject({ timeout: 60_000 });
    expect(AgentActionSchema.parse({ action: "waitForText", text: "x" })).toMatchObject({ timeout: 10_000 });
  });

  describe("rejects invalid or hallucinated model output", () => {
    it.each([
      ["relative navigate path", { action: "navigate", url: "tests/evals/mock_pages/popup.html" }],
      ["empty URL", { action: "navigate", url: "" }],
      ["negative orbitId", { action: "click", orbitId: -5 }],
      ["float orbitId", { action: "click", orbitId: 3.7 }],
      ["string orbitId", { action: "click", orbitId: "12" }],
      ["type without text", { action: "type", orbitId: 5 }],
      ["invalid scroll direction", { action: "scroll", direction: "diagonal", amount: 300 }],
      ["unknown action", { action: "warpDrive", speed: 9.9 }],
      ["switchTab without tabId", { action: "switchTab" }],
      ["finish with a non-string answer", { action: "finish", answer: 1299 }],
      ["negative tabId", { action: "switchTab", tabId: -1 }],
      ["missing action field", { orbitId: 10 }],
      ["empty object", {}],
    ])("%s", (_name, raw) => {
      expect(parses(raw)).toBe(false);
    });
  });
});
