// ──────────────────────────────────────────────────
//  Orbit – Metrics Tracker
//  Tracks LLM token usage, cost estimates, timing,
//  action counts, and self-healing events per run.
// ──────────────────────────────────────────────────

import { TokenPrice, TokenUsage } from "../llm/LLMClient";

/**
 * Estimates the number of tokens in a text string.
 * Rule of thumb: 1 token ≈ 4 characters.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** "2.4s". */
export function formatDuration(ms: number): string {
  return (ms / 1000).toFixed(1) + "s";
}

/**
 * "$0" for nothing, two significant digits below a cent ("$0.00042"), else
 * cents ("$0.19"); "~" in front when the token counts were estimated.
 */
export function formatCost(usd: number, estimated = false): string {
  const amount = usd === 0 ? "$0" : usd < 0.01 ? `$${Number(usd.toPrecision(2))}` : `$${usd.toFixed(2)}`;
  return estimated && usd !== 0 ? `~${amount}` : amount;
}

export interface MetricsSummary {
  durationMs:          number;
  stepCount:           number;
  actionCount:         number;
  llmCalls:            number;
  promptTokens:        number;
  completionTokens:    number;
  totalTokens:         number;
  /** Estimated cost in US dollars, from the token counts and ORBIT_COST_* rates. */
  /** From each model's price; undefined when a model's price is not known. */
  costUsd?:            number;
  /** True when at least one call had no provider token count and was estimated. */
  tokensEstimated:     boolean;
  selfHealingTriggers: number;
  recordingPath?:      string;
}

export class MetricsTracker {
  private startTime:           number;
  private _llmCalls:            number = 0;
  private _promptTokens:        number = 0;
  private _completionTokens:    number = 0;
  private _actionCount:         number = 0;
  private _estimatedCalls:      number = 0;
  private _costUsd:             number = 0;
  private _unpricedCalls:       number = 0;

  constructor() {
    this.startTime = Date.now();
  }

  /**
   * Call after each LLM response. Uses the provider's token counts when
   * given; otherwise falls back to a character-based estimate.
   */
  recordLlmCall(promptText: string, responseText: string, usage?: TokenUsage, price?: TokenPrice): void {
    this._llmCalls++;
    if (!usage) this._estimatedCalls++;
    const input  = usage?.inputTokens  ?? estimateTokens(promptText);
    const output = usage?.outputTokens ?? estimateTokens(responseText);
    this._promptTokens     += input;
    this._completionTokens += output;
    if (price) this._costUsd += (input / 1_000_000) * price.input + (output / 1_000_000) * price.output;
    else this._unpricedCalls++;
  }

  /** Call when an action is dispatched to the executor. */
  recordAction(): void {
    this._actionCount++;
  }

  /** Build the final metrics summary. */
  summary(stepCount: number, selfHealingTriggers: number, recordingPath?: string): MetricsSummary {
    const durationMs       = Date.now() - this.startTime;
    const totalTokens      = this._promptTokens + this._completionTokens;
    const costUsd          = this._unpricedCalls > 0 ? undefined : this._costUsd;

    return {
      durationMs,
      stepCount,
      actionCount:         this._actionCount,
      llmCalls:            this._llmCalls,
      promptTokens:        this._promptTokens,
      completionTokens:    this._completionTokens,
      totalTokens,
      costUsd,
      tokensEstimated:     this._estimatedCalls > 0,
      selfHealingTriggers,
      recordingPath,
    };
  }

  /**
   * Logs a formatted metrics card to the console.
   * Accepts a logger instance with a .dim() or .info() method.
   */
  logCard(
    summary: MetricsSummary,
    logger: { info: (m: string) => void; dim: (m: string) => void }
  ): void {
    logger.info("---------------- Run Metrics ----------------");
    logger.info(`  Duration           : ${formatDuration(summary.durationMs)}`);
    logger.info(`  Steps / Actions    : ${summary.stepCount} steps / ${summary.actionCount} actions`);
    logger.info(`  LLM Calls          : ${summary.llmCalls}`);
    const approx = summary.tokensEstimated ? "~" : "";
    logger.info(`  Tokens (in / out)  : ${approx}${summary.promptTokens.toLocaleString()} / ${approx}${summary.completionTokens.toLocaleString()} (${approx}${summary.totalTokens.toLocaleString()} total${summary.tokensEstimated ? ", partly estimated" : ""})`);
    logger.info(`  Est. Cost (USD)    : ${summary.costUsd === undefined ? "unknown (set ORBIT_COST_* for this model)" : formatCost(summary.costUsd, summary.tokensEstimated)}`);
    logger.info(`  Self-Healing       : ${summary.selfHealingTriggers} overlay dismissal(s)`);
    if (summary.recordingPath) {
      logger.info(`  Recording          : ${summary.recordingPath}`);
    }
    logger.info("------------------------------------------------");
  }
}
