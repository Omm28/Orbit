// ──────────────────────────────────────────────────
//  Orbit – Safety policy
//  What the guardrails allow and block. Defaults live here; a user can
//  override any field with an orbit.policy.json file (or ORBIT_POLICY=path)
//  instead of editing source.
// ──────────────────────────────────────────────────

import fs from "fs";
import path from "path";
import { z } from "zod";
import { logger } from "../utils/logger";

export const SafetyPolicySchema = z.object({
  /** Hostnames the agent may visit. Subdomains are included ("github.com" allows "gist.github.com"). */
  allowedDomains: z.array(z.string().min(1)),
  /** Allow file:// pages (used by the local eval suite). */
  allowFileUrls: z.boolean(),
  /** Words or phrases that block an interaction when found, as whole words, on the target element. */
  riskyKeywords: z.array(z.string().min(1)),
  /** Regular expressions (case-insensitive) for URLs that indicate a payment or destructive flow. */
  riskyUrlPatterns: z.array(z.string().min(1)),
  /** Phrases in page text that indicate a risky action has already completed. */
  riskyConfirmationPhrases: z.array(z.string().min(1)),
  /** The only folder uploadFile may read from. Paths are resolved inside it. */
  uploadDir: z.string().min(1),
});

export type SafetyPolicy = z.infer<typeof SafetyPolicySchema>;

export const DEFAULT_POLICY: SafetyPolicy = {
  // Exact sites, not hosting platforms: "herokuapp.com" or "google.com"
  // (sites.google.com) would let anyone publish a page the agent may visit.
  // localhost is not here either; add it in orbit.policy.json to test a
  // local app, knowing it also exposes other local services.
  allowedDomains: [
    "wikipedia.org",
    "www.google.com",
    "github.com",
    "the-internet.herokuapp.com",
  ],
  allowFileUrls: true,
  // Matched as whole words (see normalizeWords in Guardrails.ts), so list
  // the forms you mean: "pay" does not match "payment".
  riskyKeywords: [
    "buy",
    "buy now",
    "purchase",
    "pay",
    "pay now",
    "payment",
    "checkout",
    "check out",
    "place order",
    "order now",
    "confirm order",
    "complete order",
    "delete account",
    "close account",
    "deactivate",
    "terminate",
    "wipe",
    "credit card",
    "card number",
    "subscribe",
  ],
  riskyUrlPatterns: [
    "/checkout",
    "/payment",
    "/pay\\b",
    "/order/confirm",
    "/purchase",
    "/delete[-_]?account",
    "/account/delete",
    "/billing",
    "/subscribe",
  ],
  riskyConfirmationPhrases: [
    "order confirmed",
    "order placed",
    "payment processed",
    "payment successful",
    "payment complete",
    "purchase complete",
    "account deleted",
    "account deactivated",
    "successfully deleted",
    "thank you for your order",
    "your card has been charged",
  ],
  uploadDir: "./uploads",
};

/**
 * Loads the safety policy. A file passed in must exist; with none, it looks
 * at ORBIT_POLICY, then ./orbit.policy.json, and uses the defaults if
 * neither is there. Fields present in the file replace the defaults;
 * missing fields keep them.
 */
export function loadPolicy(file?: string): SafetyPolicy {
  const resolved = path.resolve(file ?? process.env.ORBIT_POLICY ?? "orbit.policy.json");
  if (!fs.existsSync(resolved)) {
    if (file) throw new Error(`Safety policy file not found: ${resolved}`);
    return DEFAULT_POLICY;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(resolved, "utf-8"));
  } catch (err) {
    throw new Error(`Could not parse safety policy ${resolved}: ${(err as Error).message}`);
  }

  const parsed = SafetyPolicySchema.partial().safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid safety policy ${resolved}: ${parsed.error.message}`);
  }

  logger.info(`Safety policy loaded from ${resolved}`);
  return { ...DEFAULT_POLICY, ...parsed.data };
}
