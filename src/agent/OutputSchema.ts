// ──────────────────────────────────────────────────
//  Orbit – Structured output
//  A caller can pass a JSON Schema for the result. The model is shown the
//  schema and must finish with "data" that matches it; a finish whose data
//  does not match is sent back to the model as a failed step.
// ──────────────────────────────────────────────────

import { z } from "zod";

export type OutputCheck = (data: unknown) => { ok: true } | { ok: false; problem: string };

/** Turns a JSON Schema into a checker. Throws a readable error for a schema Orbit cannot use. */
export function compileOutputSchema(schema: object): OutputCheck {
  let validator: z.ZodType;
  try {
    validator = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (err: any) {
    throw new Error(`Invalid output schema: ${err.message ?? err}`);
  }
  return (data) => {
    if (data === undefined) return { ok: false, problem: `the task has an OUTPUT SCHEMA, so finish must include "data"` };
    const result = validator.safeParse(data);
    if (result.success) return { ok: true };
    const issues = result.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
      .join("; ");
    return { ok: false, problem: `"data" does not match the OUTPUT SCHEMA: ${issues}` };
  };
}
