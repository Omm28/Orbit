// ──────────────────────────────────────────────────
//  Orbit – Human-in-the-loop prompts
//  Questions go to stderr, so a run whose stdout is machine-read (--json,
//  MCP) stays clean. If stdin is closed (cron, CI, a service) a question
//  is answered as if the user pressed Enter, instead of waiting forever.
// ──────────────────────────────────────────────────

import readline from "readline";
import { logger } from "./logger";

/** Explicit setting wins; otherwise the NON_INTERACTIVE environment variable decides. */
export function isNonInteractive(nonInteractive?: boolean): boolean {
  return nonInteractive ?? process.env.NON_INTERACTIVE === "true";
}

// One reader for the whole process. A readline interface per question
// loses lines: answers typed or piped ahead of the next question arrive
// while no interface is listening. Lines are queued until asked for, and
// stdin is paused in between so it never keeps the process alive.
let reader: readline.Interface | undefined;
const pendingLines: string[] = [];
const waiting: ((line: string) => void)[] = [];
let stdinEnded = false;

function startReader(): readline.Interface {
  if (reader) return reader;
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const next = waiting.shift();
    if (next) next(line);
    else pendingLines.push(line);
    if (waiting.length === 0) rl.pause();
  });
  rl.on("close", () => {
    stdinEnded = true;
    for (const next of waiting.splice(0)) next("");
  });
  return (reader = rl);
}

/** Asks on stderr and reads one line from stdin; resolves "" once stdin has ended. */
export function readLine(question: string): Promise<string> {
  process.stderr.write(question);
  const queued = pendingLines.shift();
  if (queued !== undefined) return Promise.resolve(queued);
  if (stdinEnded) return Promise.resolve("");
  const rl = startReader();
  return new Promise((resolve) => {
    waiting.push(resolve);
    rl.resume();
  });
}

/** Pauses until the user presses Enter (or stdin ends). Returns at once when non-interactive. */
export async function waitForUserEnter(
  promptMessage: string,
  { nonInteractive, readAnswer = readLine }: { nonInteractive?: boolean; readAnswer?: (q: string) => Promise<string> } = {},
): Promise<void> {
  if (isNonInteractive(nonInteractive)) {
    logger.info("[HITL] Non-interactive mode; not waiting for the user.");
    return;
  }
  await readAnswer(promptMessage);
}

/**
 * Asks a yes/no question. Defaults to "no": an empty answer, anything other
 * than y/yes, a closed stdin, or non-interactive mode all return false, so
 * unattended runs never approve anything.
 */
export async function askYesNo(
  question: string,
  { nonInteractive, readAnswer = readLine }: { nonInteractive?: boolean; readAnswer?: (q: string) => Promise<string> } = {},
): Promise<boolean> {
  if (isNonInteractive(nonInteractive)) {
    logger.info("[HITL] Non-interactive mode; answering no.");
    return false;
  }
  const answer = (await readAnswer(`${question} [y/N] `)).trim().toLowerCase();
  return answer === "y" || answer === "yes";
}
