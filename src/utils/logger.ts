// ──────────────────────────────────────────────────
//  Orbit – Terminal output
//
//  Two kinds of output:
//    logger    diagnostic lines (timestamp, level, detail), for debugging
//              and for library and MCP use
//    progress  the short step-by-step view the CLI shows by default
//
//  The mode picks which one is printed: "verbose" (the default for library
//  use) prints the logger, "progress" (the CLI) prints progress plus
//  warnings and errors, "silent" prints nothing.
// ──────────────────────────────────────────────────

import { Subtask } from "../types";
import { maskActive } from "../agent/secrets";

export type OutputMode = "verbose" | "progress" | "silent";

const C = {
  cyan: "\x1b[36m", magenta: "\x1b[35m", yellow: "\x1b[33m", red: "\x1b[31m",
  green: "\x1b[32m", gray: "\x1b[90m", blue: "\x1b[34m", bold: "\x1b[1m", reset: "\x1b[0m",
};

let mode: OutputMode = "verbose";
// stdout by default; --json and MCP move everything to stderr so stdout
// carries only the result.
let sink: (line: string) => void = (line) => console.log(line);
// Every line goes out through here, with the running tasks' secrets masked.
const write = (line: string) => sink(maskActive(line));
// NO_COLOR (https://no-color.org) and output that is not a terminal get plain text.
let color = !process.env.NO_COLOR && !!process.stdout.isTTY;

export const getOutputMode = (): OutputMode => mode;

export function setOutputMode(next: OutputMode): void {
  mode = next;
}

export function logToStderr(): void {
  sink = (line) => console.error(line);
  color = !process.env.NO_COLOR && !!process.stderr.isTTY;
}

const paint = (code: string, text: string) => (color ? `${code}${text}${C.reset}` : text);

function time(): string {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

type Level = "info" | "action" | "warn" | "error" | "success" | "dim" | "plan";
const LEVELS: Record<Level, { tag: string; code: string }> = {
  info:    { tag: "INFO ", code: C.cyan },
  action:  { tag: "ACT  ", code: C.magenta },
  warn:    { tag: "WARN ", code: C.yellow },
  error:   { tag: "ERROR", code: C.red },
  success: { tag: "OK   ", code: C.green },
  dim:     { tag: "     ", code: C.gray },
  plan:    { tag: "PLAN ", code: C.blue },
};

function log(level: Level, message: string): void {
  if (mode === "silent") return;
  if (mode === "progress") {
    // Only problems reach the short view, without the debug tags.
    if (level !== "warn" && level !== "error") return;
    const text = message.replace(/^(\[[^\]]+\]\s*)+/, "");
    write(paint(level === "warn" ? C.yellow : C.red, `   ${level === "warn" ? "!" : "✖"} ${text}`));
    return;
  }
  const { tag, code } = LEVELS[level];
  write(`${paint(C.gray, time())} ${paint(code + C.bold, tag)} ${message}`);
}

const STATUS_ICON: Record<string, string> = { done: "[x]", in_progress: "[>]", todo: "[ ]" };

export const logger = {
  info   : (msg: string) => log("info", msg),
  action : (msg: string) => log("action", msg),
  warn   : (msg: string) => log("warn", msg),
  error  : (msg: string) => log("error", msg),
  success: (msg: string) => log("success", msg),
  dim    : (msg: string) => log("dim", msg),
  plan: (subtasks: Subtask[]) => {
    if (mode !== "verbose" || subtasks.length === 0) return;
    log("plan", "");
    for (const st of subtasks) {
      const code = st.status === "done" ? C.green : st.status === "in_progress" ? C.blue : C.gray;
      write(paint(code, `               ${STATUS_ICON[st.status] ?? "?"} ${st.title}`));
    }
  },
};

/** The CLI's default view: one line per action, the plan when it changes, and a summary. */
export const progress = {
  print(line = ""): void {
    if (mode === "progress") write(line);
  },
  header(task: string, model: string): void {
    progress.print(`${paint(C.bold, "Orbit")} ${paint(C.gray, `· ${model}`)}`);
    progress.print(`${paint(C.gray, "Task")}  ${task}`);
  },
  plan(subtasks: Subtask[]): void {
    if (subtasks.length === 0) return;
    const items = subtasks.map((s) => (s.status === "done" ? paint(C.green, `✓ ${s.title}`)
      : s.status === "in_progress" ? paint(C.bold, `▸ ${s.title}`) : paint(C.gray, s.title)));
    progress.print(`${paint(C.gray, "Plan")}  ${items.join(paint(C.gray, " · "))}`);
  },
  /** The model's reason for the next actions, dimmed. */
  thought(text: string): void {
    progress.print(`      ${paint(C.gray, text)}`);
  },
  /** `  3  click [4] "Buy now"  ✓` — step is shown on the step's first action only. */
  action(step: number | undefined, text: string, outcome: "ok" | "approved" | "failed" | "blocked"): void {
    const mark = outcome === "ok" ? paint(C.green, "✓")
      : outcome === "approved" ? paint(C.yellow, "✓ approved")
      : outcome === "failed" ? paint(C.red, "✖ failed") : paint(C.red, "✖ blocked");
    progress.print(`${paint(C.gray, step === undefined ? "    " : String(step).padStart(3) + " ")} ${text}  ${mark}`);
  },
  /** An indented detail under the last action (a block reason, an error). */
  detail(text: string, tone: "red" | "gray" = "gray"): void {
    progress.print(`      ${paint(tone === "red" ? C.red : C.gray, text)}`);
  },
  done(ok: boolean, headline: string, stats: string): void {
    progress.print();
    progress.print(`${ok ? paint(C.green + C.bold, "✔ " + headline) : paint(C.red + C.bold, "✖ " + headline)}  ${paint(C.gray, stats)}`);
  },
};
