// ──────────────────────────────────────────────────
//  Orbit – Human-in-the-loop prompts
//  Questions go to stderr, so a run whose stdout is machine-read (--json,
//  MCP) stays clean. If stdin is closed (cron, CI, a service) a question
//  is answered as if the user pressed Enter, instead of waiting forever.
// ──────────────────────────────────────────────────

import readline from "readline";
import { logger } from "./logger";
import { envFlag } from "./env";
import { maskActive } from "../agent/secrets";

/** Explicit setting wins; otherwise the NON_INTERACTIVE environment variable decides. */
export function isNonInteractive(nonInteractive?: boolean): boolean {
  return nonInteractive ?? envFlag("NON_INTERACTIVE", false);
}

// One reader for the whole process. A readline interface per question
// loses lines: answers typed or piped ahead of the next question arrive
// while no interface is listening. Lines are queued until asked for, and
// stdin is paused in between so it never keeps the process alive.
let reader: readline.Interface | undefined;
const pendingLines: string[] = [];
const waiting: ((line: string, answered: boolean) => void)[] = [];
let stdinEnded = false;

function startReader(): readline.Interface {
  if (reader) return reader;
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const next = waiting.shift();
    if (next) next(line, true);
    else pendingLines.push(line);
    if (waiting.length === 0) rl.pause();
  });
  rl.on("close", () => {
    stdinEnded = true;
    for (const next of waiting.splice(0)) next("", false);
  });
  return (reader = rl);
}

/**
 * Asks on stderr and reads one line from stdin. `answered` is false when
 * stdin ended instead (cron, CI, `< /dev/null`): the line is then "".
 */
function readAnswer(question: string): Promise<{ line: string; answered: boolean }> {
  process.stderr.write(maskActive(question));
  const queued = pendingLines.shift();
  if (queued !== undefined) return Promise.resolve({ line: queued, answered: true });
  if (stdinEnded) return Promise.resolve({ line: "", answered: false });
  const rl = startReader();
  return new Promise((resolve) => {
    waiting.push((line, answered) => resolve({ line, answered }));
    rl.resume();
  });
}

/** Asks on stderr and reads one line from stdin; resolves "" once stdin has ended. */
export async function readLine(question: string): Promise<string> {
  return (await readAnswer(question)).line;
}

/**
 * Asks a yes/no question. Defaults to "no": an empty answer, anything other
 * than y/yes, a closed stdin, or non-interactive mode all return false, so
 * unattended runs never approve anything.
 */
export async function askYesNo(question: string, options: AskOptions = {}): Promise<boolean> {
  return (await ask(question, options)).yes;
}

type AskOptions = { nonInteractive?: boolean; readAnswer?: (q: string) => Promise<string> };

/**
 * askYesNo, also saying whether anyone answered: false in non-interactive
 * mode or when stdin ended first, so a trace can tell "the user said no"
 * from "nobody was there".
 */
export async function ask(question: string, { nonInteractive, readAnswer: read }: AskOptions = {}): Promise<{ yes: boolean; answered: boolean }> {
  if (isNonInteractive(nonInteractive)) {
    logger.info("[HITL] Non-interactive mode; answering no.");
    return { yes: false, answered: false };
  }
  const { line, answered } = read ? { line: await read(`${question} [y/N] `), answered: true } : await readAnswer(`${question} [y/N] `);
  const answer = line.trim().toLowerCase();
  return { yes: answer === "y" || answer === "yes", answered };
}
