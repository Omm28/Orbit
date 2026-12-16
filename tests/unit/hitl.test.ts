import { afterEach, describe, expect, it } from "vitest";
import { askYesNo } from "../../src/utils/hitl";

const answering = (answer: string) => async () => answer;

describe("askYesNo", () => {
  afterEach(() => { delete process.env.NON_INTERACTIVE; });

  it.each(["y", "Y", "yes", " YES "])("treats %j as yes", async (answer) => {
    expect(await askYesNo("Allow?", answering(answer))).toBe(true);
  });

  it.each(["", "n", "no", "sure", "yep"])("treats %j as no", async (answer) => {
    expect(await askYesNo("Allow?", answering(answer))).toBe(false);
  });

  it("always answers no in non-interactive mode, without asking", async () => {
    process.env.NON_INTERACTIVE = "true";
    let asked = false;
    expect(await askYesNo("Allow?", async () => { asked = true; return "y"; })).toBe(false);
    expect(asked).toBe(false);
  });
});
