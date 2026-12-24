import { ChatMessage } from "../types";
import { ChatOptions, LLMClient, LLMReply } from "./LLMClient";
import { GeminiClient } from "./Gemini";
import { OllamaClient } from "./Ollama";
import { OpenAIClient } from "./OpenAI";
import { logger } from "../utils/logger";
import { setting } from "../utils/env";
import { unlessStopped } from "../utils/limit";

export type LlmErrorKind = "rate_limit" | "auth" | "network" | "other";

/** Sorts provider errors by whether waiting could fix them. */
export function classifyLlmError(err: unknown): LlmErrorKind {
  const text = String((err as any)?.message ?? err) + " " + String((err as any)?.status ?? "");
  if (/\b429\b|RESOURCE_EXHAUSTED|rate.?limit|quota/i.test(text)) return "rate_limit";
  if (/\b(401|403)\b|PERMISSION_DENIED|UNAUTHENTICATED|api key|invalid.?key/i.test(text)) return "auth";
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|socket hang up|network|timed out|\b(500|502|503|504)\b|UNAVAILABLE|overloaded/i.test(text)) {
    return "network";
  }
  return "other";
}

export class LlmTimeoutError extends Error {
  constructor(provider: string, ms: number) {
    super(`${provider} request timed out after ${Math.round(ms / 1000)}s`);
    this.name = "LlmTimeoutError";
  }
}

/**
 * Runs request with an AbortSignal and rejects with LlmTimeoutError after
 * ms. The signal is aborted at the timeout too, so a client that passes it
 * on stops the underlying HTTP request instead of leaving it running (and
 * billing) in the background. When the caller stops, it rejects at once and
 * leaves no timer behind, also for a client that ignores the signal.
 */
export function withTimeout<T>(request: (signal: AbortSignal) => Promise<T>, ms: number, provider: string, caller?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  if (!(ms > 0)) return unlessStopped(request(controller.signal), caller);
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new LlmTimeoutError(provider, ms));
    }, ms);
  });
  return unlessStopped(Promise.race([request(controller.signal), timeout]), caller).finally(() => clearTimeout(timer));
}

/**
 * The wait a provider asked for, if its error says ("Please retry in
 * 31.5s", "retryDelay": "31s"). Lets a retry respect a rate limit's
 * window instead of guessing.
 */
export function retryAfterMs(err: unknown): number | undefined {
  const text = String((err as any)?.message ?? err);
  const match = text.match(/retry in ([\d.]+)\s*s/i) ?? text.match(/"retryDelay"\s*:\s*"([\d.]+)s"/i);
  if (!match) return undefined;
  const seconds = parseFloat(match[1]);
  return Number.isFinite(seconds) ? Math.ceil(seconds * 1000) : undefined;
}

/**
 * The provider's own explanation in one sentence. SDK errors often carry
 * the whole JSON response body ({"error":{"message":…,"details":[…]}}),
 * which is unreadable in a terminal.
 */
export function providerMessage(err: unknown): string {
  let text = String((err as any)?.message ?? err);
  const json = text.indexOf("{");
  if (json >= 0) {
    try {
      const inner = JSON.parse(text.slice(json))?.error?.message;
      if (typeof inner === "string") text = `${text.slice(0, json).trim()} ${inner}`.trim();
    } catch { /* not JSON after all */ }
  }
  const firstSentence = text.split("\n")[0].split(/(?<=\.)\s+(?=[A-Z])/)[0].trim();
  return firstSentence.length > 200 ? firstSentence.slice(0, 199) + "…" : firstSentence;
}

export function createClient(provider: string): LLMClient {
  switch (provider.toLowerCase()) {
    case "gemini": return new GeminiClient();
    case "ollama": return new OllamaClient();
    case "openai": return new OpenAIClient();
    default:       throw new Error(`Unknown LLM provider: ${provider}`);
  }
}

export interface FallbackOptions {
  /** How long to skip the primary after a rate limit or network error. */
  cooldownMs?: number;
  /** Give up on a single request after this long (0 disables). */
  timeoutMs?: number;
  /** Clock, injectable for tests. */
  now?: () => number;
}

/**
 * Sends each request to the primary model and falls back to the backup when
 * it fails. How long the primary is skipped depends on the error:
 *   rate limit / network → skipped for a cooldown, then tried again
 *   auth                 → skipped for the rest of the run (won't fix itself)
 *   other                → only this request falls back
 */
export class FallbackClient implements LLMClient {
  private primaryAvailableAt = 0;
  /** Set when the primary rejected our key; reported with every later failure. */
  private primaryAuthError?: unknown;
  private readonly cooldownMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(
    private readonly primary: { name: string; client: LLMClient | null },
    private readonly backup:  { name: string; client: LLMClient | null },
    options: FallbackOptions = {},
  ) {
    this.cooldownMs = options.cooldownMs ?? setting("LLM_FALLBACK_COOLDOWN_MS");
    this.timeoutMs  = options.timeoutMs  ?? setting("LLM_TIMEOUT_MS");
    this.now = options.now ?? Date.now;
  }

  /**
   * Builds clients from provider names. A backup that fails to initialise is
   * left out with a warning; a primary that fails is an error unless there
   * is a backup to use instead, so a missing key is reported before the
   * browser even starts.
   */
  static create(primaryProvider: string, backupProvider?: string, options?: FallbackOptions): FallbackClient {
    let primary: LLMClient | null = null;
    let primaryError: unknown;
    try {
      primary = createClient(primaryProvider);
    } catch (err) {
      primaryError = err;
    }
    let backup: LLMClient | null = null;
    if (backupProvider && backupProvider.toLowerCase() !== primaryProvider.toLowerCase()) {
      try {
        backup = createClient(backupProvider);
      } catch (err: any) {
        logger.warn(`Could not start the backup model "${backupProvider}": ${err.message ?? err}`);
      }
    }
    if (!primary) {
      if (!backup) throw primaryError;
      logger.warn(`Could not start "${primaryProvider}" (${(primaryError as Error).message ?? primaryError}); using ${backupProvider}.`);
    }
    return new FallbackClient({ name: primaryProvider, client: primary }, { name: backupProvider ?? "none", client: backup }, options);
  }

  private primaryUsable(): boolean {
    if (!this.primary.client || this.primaryAuthError) return false;
    // With no backup, a cooldown would only mean failing without trying.
    return !this.backup.client || this.now() >= this.primaryAvailableAt;
  }

  private ask(side: { name: string; client: LLMClient | null }, messages: ChatMessage[], options?: ChatOptions): Promise<LLMReply> {
    return withTimeout((limit) => side.client!.chat(messages, {
      ...options, signal: options?.signal ? AbortSignal.any([options.signal, limit]) : limit,
    }), this.timeoutMs, side.name, options?.signal);
  }

  async chat(messages: ChatMessage[], options?: ChatOptions): Promise<LLMReply> {
    let primaryError: unknown = this.primaryAuthError;

    if (this.primaryUsable()) {
      try {
        return await this.ask(this.primary, messages, options);
      } catch (err) {
        primaryError = err;
        const kind = classifyLlmError(err);
        // With no backup there is nothing to switch to; the caller reports the error.
        const say = this.backup.client ? (text: string) => logger.warn(text) : () => {};
        if (kind === "auth") {
          this.primaryAuthError = err;
          say(`Primary LLM (${this.primary.name}) rejected our credentials; using ${this.backup.name} for the rest of the run.`);
        } else if (kind === "rate_limit" || kind === "network") {
          this.primaryAvailableAt = this.now() + this.cooldownMs;
          say(`Primary LLM (${this.primary.name}) ${kind === "rate_limit" ? "is rate limited" : "is unreachable"}; using ${this.backup.name} for ${Math.round(this.cooldownMs / 1000)}s.`);
        } else {
          say(`Primary LLM (${this.primary.name}) failed: ${(err as Error).message ?? err}. Trying ${this.backup.name} for this request.`);
        }
      }
    }

    if (this.backup.client) {
      try {
        return await this.ask(this.backup, messages, options);
      } catch (backupError) {
        // The primary was skipped for a cooldown, but the backup is down
        // too: the primary is the only chance left, so try it now.
        if (!primaryError && this.primary.client) {
          try {
            const reply = await this.ask(this.primary, messages, options);
            this.primaryAvailableAt = 0;
            return reply;
          } catch (err) {
            primaryError = err;
          }
        }
        if (primaryError) {
          throw new Error(
            `Both LLM providers failed. ${this.primary.name}: ${(primaryError as Error).message ?? primaryError}; ` +
            `${this.backup.name}: ${(backupError as Error).message ?? backupError}`,
          );
        }
        throw backupError;
      }
    }

    if (primaryError) throw primaryError;
    throw new Error("No LLM provider available: the primary is unavailable and no backup is configured.");
  }
}
