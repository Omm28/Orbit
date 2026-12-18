import { describe, expect, it } from "vitest";
import { spokenYes } from "../../src/voice/speech";

describe("spokenYes: only a clear yes approves", () => {
  it.each(["yes", "Yes.", "yeah", "Yep, go ahead!", "okay", "Sure", "go ahead", "do it", "approve", "Allow it"])("%j is yes", (heard) => {
    expect(spokenYes(heard)).toBe(true);
  });

  it.each([
    "", "no", "No, wait", "yes, wait", "yes? what is it buying", "yes no", "don't", "not yet", "stop",
    "cancel that", "I guess", "what", "hold on, yes", "nope", "yesterday I said so",
  ])("%j is no", (heard) => {
    expect(spokenYes(heard)).toBe(false);
  });
});
