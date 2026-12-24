// ──────────────────────────────────────────────────
//  Orbit – Waiting, with an end
// ──────────────────────────────────────────────────

import { setTimeout as sleep } from "timers/promises";

/** The longest a timer can wait (24 days); a longer one would go off at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** The result of `work`, or an error with `message` when it takes longer than `ms`. The work itself is left alone. */
export async function within<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  work.catch(() => undefined); // it may still fail after the time is up
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Waits, but not past a stop: a timer left running would keep the whole program alive. */
export async function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  try { await sleep(ms, undefined, { signal }); } catch { throw stopReason(signal!); }
}

/** Why a run was stopped from outside: the caller's own error message, or a plain one. */
export function stopReason(signal: AbortSignal): Error {
  const { reason } = signal;
  // abort() without a reason gives a DOMException that only says it was aborted.
  return reason instanceof Error && reason.name !== "AbortError" ? reason : new Error(typeof reason === "string" && !/AbortError/.test(reason) ? `Stopped: ${reason}` : "Stopped by the caller.");
}

/** `work`, or a rejection as soon as the signal says stop. */
export async function unlessStopped<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  work.catch(() => undefined);
  let stop: (() => void) | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      stop = () => reject(stopReason(signal));
      if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
    })]);
  } finally {
    if (stop) signal.removeEventListener("abort", stop);
  }
}
