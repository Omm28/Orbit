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

/** Reads one line from stdin; resolves "" if stdin ends without one. */
export function readLine(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    let answered = false;
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(answer);
    });
    rl.on("close", () => {
      if (!answered) resolve("");
    });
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
