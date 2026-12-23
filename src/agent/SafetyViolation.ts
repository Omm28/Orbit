// ──────────────────────────────────────────────────
//  Orbit – SafetyViolation
//  A typed error for guardrail blocks, so the agent loop can tell a policy
//  decision apart from an ordinary execution failure without parsing text.
// ──────────────────────────────────────────────────

/**
 * pre-action:  the action was refused before it ran
 * network:     a navigation the action triggered was blocked before it loaded
 * request:     a request that would change something was paused before it was sent
 * post-action: the page the action led to looks risky (detection, not prevention)
 */
export type SafetyStage = "pre-action" | "network" | "request" | "post-action";

export class SafetyViolation extends Error {
  constructor(
    public readonly stage: SafetyStage,
    public readonly reason: string,
    /** For the network stage: the navigation that was blocked. */
    public readonly url?: string,
    /** For the network stage: its HTTP method (a form may POST). */
    public readonly method?: string,
    /** For the request stage: the question to ask, with what the request contains. */
    public readonly question?: string,
    /** For the request stage: it was sent by the page before this action, which has not run yet. */
    public readonly beforeAction?: boolean,
    /** No approval can allow it, so nobody is asked. */
    public readonly final?: boolean,
  ) {
    super(`Safety violation (${stage}): ${reason}`);
    this.name = "SafetyViolation";
  }
}

export function isSafetyViolation(err: unknown): err is SafetyViolation {
  return err instanceof SafetyViolation;
}
