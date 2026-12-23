import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import { USAGE, UsageError, exitCode, parseCli } from "../../src/cliArgs";

const run = (...argv: string[]) => {
  const c = parseCli(argv);
  if (c.kind !== "run") throw new Error(`expected run, got ${c.kind}`);
  return c.options;
};

describe("parseCli", () => {
  it("takes the task from the words, with or without the run command", () => {
    expect(run("find", "the", "price").task).toBe("find the price");
    expect(run("run", "find the price").task).toBe("find the price");
  });

  it("reads every option", () => {
    const o = run("task", "--headless", "--max-steps", "15", "--provider", "Ollama", "--allow", "news.ycombinator.com",
      "--allow", "https://Docs.Python.org/3/", "--policy", "p.json",
      "--schema", "s.json", "--trace", "--trace-dir", "t", "--record", "--otel", "--non-interactive", "--voice", "--json", "--verbose");
    expect(o).toEqual({
      task: "task", headless: true, maxSteps: 15, provider: "ollama", allow: ["news.ycombinator.com", "docs.python.org"],
      policy: "p.json", schema: "s.json",
      trace: true, traceDir: "t", record: true, otel: true, nonInteractive: true, voice: true, json: true, verbose: true,
    });
  });

  it("defaults the switches to off and leaves the rest to the environment", () => {
    expect(run("task")).toMatchObject({ headless: false, trace: false, otel: false, voice: false, json: false, maxSteps: undefined, provider: undefined });
  });

  it("recognises help and version", () => {
    expect(parseCli(["--help"]).kind).toBe("help");
    expect(parseCli(["-v"]).kind).toBe("version");
  });

  it.each([
    [["task", "--max-steps", "0"], /--max-steps must be a positive integer/],
    [["task", "--max-steps", "ten"], /--max-steps must be a positive integer/],
    [["task", "--provider", "claude"], /--provider must be one of/],
    [["task", "--nope"], /^Unknown option --nope\.$/],
    [["task", "--allow", "not a domain"], /--allow needs a domain/],
    [["task", "--allow", "intranet"], /--allow needs a domain/],
  ])("rejects %j", (argv, message) => {
    expect(() => parseCli(argv as string[])).toThrow(UsageError);
    expect(() => parseCli(argv as string[])).toThrow(message as RegExp);
  });
});

describe("exitCode", () => {
  it("separates success, failure and a guardrail stop", () => {
    expect(exitCode({ success: true })).toBe(0);
    expect(exitCode({ success: false })).toBe(1);
    expect(exitCode({ success: false, violation: {} })).toBe(3);
  });
});

describe("USAGE", () => {
  it("is what the README shows for orbit --help, word for word", () => {
    const readme = fs.readFileSync(path.join(__dirname, "../../README.md"), "utf8").replace(/\r\n/g, "\n");
    expect(readme).toContain("$ orbit --help\n" + USAGE + "\n```");
  });
});
