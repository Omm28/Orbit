import { spawn, spawnSync } from "child_process";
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

  it("two questions, then the process ends, although the program that answers keeps the pipe open", async () => {
    const script = `require("ts-node/register/transpile-only");
      const hitl = require(${JSON.stringify(path.resolve(__dirname, "../../src/utils/hitl.ts"))});
      (async () => {
        const first = await hitl.askYesNo("One?");
        await new Promise((r) => setTimeout(r, 200));
        process.stdout.write(first + " " + await hitl.askYesNo("Two?"));
      })();`;
    const child = spawn(process.execPath, ["-e", script]);
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { if (String(d).includes("One?")) child.stdin.write("y\n"); if (String(d).includes("Two?")) child.stdin.write("n\n"); });
    const ended = await Promise.race([new Promise((r) => child.on("close", () => r(true))), new Promise((r) => setTimeout(() => r(false), 15_000))]);
    child.kill();
    expect(ended).toBe(true);
    expect(out).toBe("true false");
  }, 20_000);

  it("answers no instead of hanging when stdin is closed, and asks on stderr", () => {
    const script = `require("ts-node/register/transpile-only");
      const hitl = require(${JSON.stringify(path.resolve(__dirname, "../../src/utils/hitl.ts"))});
      hitl.ask("Allow?").then((a) => process.stdout.write("ANSWER=" + a.yes + " ANSWERED=" + a.answered));`;
    const r = spawnSync(process.execPath, ["-e", script], { input: "", encoding: "utf8", timeout: 20_000 });
    // Nobody answered: the trace says so instead of "the user said no".
    expect(r.stdout).toBe("ANSWER=false ANSWERED=false");
    expect(r.stderr).toContain("Allow? [y/N]");
  });

  /** Runs a script with a stdin that says it is a keyboard; `type` sends a line `ms` after the start. */
  const atKeyboard = (body: string) => spawnSync(process.execPath, ["-e", `require("ts-node/register/transpile-only");
    const { PassThrough } = require("stream");
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    Object.defineProperty(process, "stdin", { value: stdin });
    const { ask } = require(${JSON.stringify(path.resolve(__dirname, "../../src/utils/hitl.ts"))});
    const type = (line, ms) => setTimeout(() => stdin.write(line + "\\n"), ms);
    const say = (...x) => process.stdout.write(x.join(",") + ";");
    (async () => { ${body} })();`], { encoding: "utf8", timeout: 20_000 }).stdout;

  it("a y typed before the question could be read does not answer it", () => {
    // Pressed twice at the first question: the second one must not approve the next order.
    expect(atKeyboard(`type("y", 300); type("y", 310); type("n", 1200);
      say((await ask("Send order 1?")).yes); await new Promise((r) => setTimeout(r, 300)); say((await ask("Send order 2?")).yes);`)).toBe("true;false;");
    // Also when the next question is there at once.
    expect(atKeyboard(`type("y", 300); type("y", 310); type("n", 1200);
      say((await ask("Send order 1?")).yes); say((await ask("Send order 2?")).yes);`)).toBe("true;false;");
  });

  it("a question nobody waits for any more does not take the next one's answer", () => {
    expect(atKeyboard(`const stop = new AbortController(); setTimeout(() => stop.abort(), 100); type("y", 800);
      const first = await ask("Send?", { signal: stop.signal }); say(first.yes, first.answered); say((await ask("Next?")).yes);`)).toBe("false,false;true;");
  });

  it("reads each answer in turn when they arrive together, then exits", () => {
    // Piped answers all arrive before the second question is asked; none may be lost.
    const script = `require("ts-node/register/transpile-only");
      const { ask } = require(${JSON.stringify(path.resolve(__dirname, "../../src/utils/hitl.ts"))});
      const both = (a) => [a.yes, a.answered];
      (async () => {
        const out = [];
        out.push(...both(await ask("First?")));
        await new Promise((r) => setTimeout(r, 200));
        out.push(...both(await ask("Second?")));
        out.push(...both(await ask("Third?")));
        process.stdout.write(out.join(","));
      })();`;
    const r = spawnSync(process.execPath, ["-e", script], { input: "y\nyes\n", encoding: "utf8", timeout: 20_000 });
    // The first answer is read live, the second was queued, the third finds stdin ended.
    expect(r.stdout).toBe("true,true,true,true,false,false");
    expect(r.status).toBe(0);
  });
});
