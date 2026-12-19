import { spawnSync } from "child_process";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { askYesNo, isNonInteractive } from "../../src/utils/hitl";

const answering = (answer: string) => ({ readAnswer: async () => answer });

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
    expect(await askYesNo("Allow?", { readAnswer: async () => { asked = true; return "y"; } })).toBe(false);
    expect(asked).toBe(false);
  });

  it("lets an explicit setting override the environment either way", () => {
    process.env.NON_INTERACTIVE = "true";
    expect(isNonInteractive(false)).toBe(false);
    delete process.env.NON_INTERACTIVE;
    expect(isNonInteractive(true)).toBe(true);
    expect(isNonInteractive()).toBe(false);
  });

  it("answers no instead of hanging when stdin is closed, and asks on stderr", () => {
    const script = `require("ts-node/register/transpile-only");
      const hitl = require(${JSON.stringify(path.resolve(__dirname, "../../src/utils/hitl.ts"))});
      hitl.askYesNo("Allow?").then((a) => process.stdout.write("ANSWER=" + a + " ANSWERED=" + hitl.lastQuestionAnswered()));`;
    const r = spawnSync(process.execPath, ["-e", script], { input: "", encoding: "utf8", timeout: 20_000 });
    // Nobody answered: the trace says so instead of "the user said no".
    expect(r.stdout).toBe("ANSWER=false ANSWERED=false");
    expect(r.stderr).toContain("Allow? [y/N]");
  });

  it("reads each answer in turn when they arrive together, then exits", () => {
    // Piped answers all arrive before the second question is asked; none may be lost.
    const script = `require("ts-node/register/transpile-only");
      const { askYesNo, lastQuestionAnswered } = require(${JSON.stringify(path.resolve(__dirname, "../../src/utils/hitl.ts"))});
      (async () => {
        const out = [];
        out.push(await askYesNo("First?"), lastQuestionAnswered());
        await new Promise((r) => setTimeout(r, 200));
        out.push(await askYesNo("Second?"), lastQuestionAnswered());
        out.push(await askYesNo("Third?"), lastQuestionAnswered());
        process.stdout.write(out.join(","));
      })();`;
    const r = spawnSync(process.execPath, ["-e", script], { input: "y\nyes\n", encoding: "utf8", timeout: 20_000 });
    // The first answer is read live, the second was queued, the third finds stdin ended.
    expect(r.stdout).toBe("true,true,true,true,false,false");
    expect(r.status).toBe(0);
  });
});
