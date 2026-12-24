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
/** Nobody reads a question and answers it faster than this. */
const TOO_FAST_MS = 200;
type Waiter = ((line: string, answered: boolean) => void) & { askedAt?: number };
const waiting: Waiter[] = [];
let stdinEnded = false;

/** Pausing is not enough on Windows: a pipe that another program keeps open would still keep this one alive. */
function rest(rl: readline.Interface): void {
  rl.pause();
  process.stdin.unref?.();
}

function startReader(): readline.Interface {
  if (reader) return reader;
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (waiting.length && Date.now() - (waiting[0].askedAt ?? -Infinity) < TOO_FAST_MS) return;
    const next = waiting.shift();
    if (next) next(line, true);
    else pendingLines.push(line);
    if (waiting.length === 0) rest(rl);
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
function readAnswer(question: string, signal?: AbortSignal): Promise<{ line: string; answered: boolean }> {
  process.stderr.write(maskActive(question));
  // At a keyboard, a line that is there already was typed before anyone could
  // read the question (Enter pressed twice, say): it answers nothing. Piped
  // answers are always there first, and count.
  const askedAt = process.stdin.isTTY ? Date.now() : -Infinity;
  if (process.stdin.isTTY) pendingLines.length = 0;
  const queued = pendingLines.shift();
  if (queued !== undefined) return Promise.resolve({ line: queued, answered: true });
  if (stdinEnded) return Promise.resolve({ line: "", answered: false });
  const rl = startReader();
  return new Promise((resolve) => {
    const answer: Waiter = (line, answered) => { signal?.removeEventListener("abort", stop); resolve({ line, answered }); };
    // Nobody waits for this answer any more; the next line belongs to the next question.
    const stop = () => {
      waiting.splice(waiting.indexOf(answer), 1);
      if (waiting.length === 0) rest(rl);
      process.stderr.write("\n");
      answer("", false);
    };
    answer.askedAt = askedAt;
    waiting.push(answer);
    if (signal?.aborted) return stop();
    signal?.addEventListener("abort", stop, { once: true });
    process.stdin.ref?.();
    rl.resume();
  });
}

/** Asks on stderr and reads one line from stdin; resolves "" once stdin has ended. */
export async function readLine(question: string, signal?: AbortSignal): Promise<string> {
  return (await readAnswer(question, signal)).line;
}

/**
 * Asks a yes/no question. Defaults to "no": an empty answer, anything other
 * than y/yes, a closed stdin, or non-interactive mode all return false, so
 * unattended runs never approve anything.
 */
export async function askYesNo(question: string, options: AskOptions = {}): Promise<boolean> {
  return (await ask(question, options)).yes;
}

type AskOptions = { nonInteractive?: boolean; /** Stops waiting for an answer: it is no. */ signal?: AbortSignal; readAnswer?: (q: string) => Promise<string> };

/**
 * askYesNo, also saying whether anyone answered: false in non-interactive
 * mode or when stdin ended first, so a trace can tell "the user said no"
 * from "nobody was there".
 */
export async function ask(question: string, { nonInteractive, signal, readAnswer: read }: AskOptions = {}): Promise<{ yes: boolean; answered: boolean }> {
  if (isNonInteractive(nonInteractive)) {
    logger.info("[HITL] Non-interactive mode; answering no.");
    return { yes: false, answered: false };
  }
  const { line, answered } = read ? { line: await read(`${question} [y/N] `), answered: true } : await readAnswer(`${question} [y/N] `, signal);
  const answer = line.trim().toLowerCase();
  return { yes: answer === "y" || answer === "yes", answered };
}
