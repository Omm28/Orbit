// ──────────────────────────────────────────────────
//  Orbit – SafetyViolation
//  A typed error for guardrail blocks, so the agent loop can tell a policy
//  decision apart from an ordinary execution failure without parsing text.
// ──────────────────────────────────────────────────

export type SafetyStage = "pre-action" | "post-action";

export class SafetyViolation extends Error {
  constructor(
    public readonly stage: SafetyStage,
    public readonly reason: string,
  ) {
    super(`Safety violation (${stage}): ${reason}`);
    this.name = "SafetyViolation";
  }
}

export function isSafetyViolation(err: unknown): err is SafetyViolation {
  return err instanceof SafetyViolation;
}
