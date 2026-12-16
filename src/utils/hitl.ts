// ──────────────────────────────────────────────────
//  Orbit – Human-in-the-Loop helper
// ──────────────────────────────────────────────────

import readline from "readline";
import { logger } from "./logger";

/**
 * Pauses terminal execution and waits for the user to press Enter.
 */
export function waitForUserEnter(promptMessage: string): Promise<void> {
  if (process.env.NON_INTERACTIVE === "true") {
    logger.info("[HITL] Non-interactive mode; auto-confirming prompt.");
    return Promise.resolve();
  }

  const rl = readline.createInterface({
    input:  process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(promptMessage, () => {
      rl.close();
      resolve();
    });
  });
}

/**
 * Asks a yes/no question on the terminal. Defaults to "no": an empty answer,
 * anything other than y/yes, or non-interactive mode all return false, so
 * unattended runs never approve anything.
 */
export async function askYesNo(
  question: string,
  readAnswer: (q: string) => Promise<string> = readLine,
): Promise<boolean> {
  if (process.env.NON_INTERACTIVE === "true") {
    logger.info("[HITL] Non-interactive mode; answering no.");
    return false;
  }
  const answer = (await readAnswer(`${question} [y/N] `)).trim().toLowerCase();
  return answer === "y" || answer === "yes";
}

function readLine(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}
