// ──────────────────────────────────────────────────
//  Orbit – SafetyViolation
//  A typed error for guardrail blocks, so the agent loop can tell a policy
//  decision apart from an ordinary execution failure without parsing text.
// ──────────────────────────────────────────────────

/**
 * pre-action:  the action was refused before it ran
 * network:     a navigation the action triggered was blocked before it loaded
 * post-action: the page the action led to looks risky (detection, not prevention)
 */
export type SafetyStage = "pre-action" | "network" | "post-action";

export class SafetyViolation extends Error {
  constructor(
    public readonly stage: SafetyStage,
    public readonly reason: string,
    /** For the network stage: the navigation that was blocked. */
    public readonly url?: string,
    /** For the network stage: its HTTP method (a form may POST). */
    public readonly method?: string,
  ) {
    super(`Safety violation (${stage}): ${reason}`);
    this.name = "SafetyViolation";
  }
}

export function isSafetyViolation(err: unknown): err is SafetyViolation {
  return err instanceof SafetyViolation;
}
