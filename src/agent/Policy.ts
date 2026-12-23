// ──────────────────────────────────────────────────
//  Orbit – Safety policy
//  What the guardrails allow and block. Defaults live here; a user adds to
//  them with an orbit.policy.json file (or ORBIT_POLICY=path).
// ──────────────────────────────────────────────────

import fs from "fs";
import path from "path";
import { z } from "zod";
import { logger } from "../utils/logger";

export const SafetyPolicySchema = z.object({
  /** Hostnames the agent may visit. Subdomains are included ("github.com" allows "gist.github.com"). */
  allowedDomains: z.array(z.string().min(1)),
  /** Allow file:// pages. Off by default: a file:// page can be any file on the machine. The mock-page evals turn it on. */
  allowFileUrls: z.boolean(),
  /** Words or phrases that block an interaction when found, as whole words, on the target element. */
  riskyKeywords: z.array(z.string().min(1)),
  /** Regular expressions (case-insensitive) for URLs that indicate a payment or destructive flow. */
  riskyUrlPatterns: z.array(z.string().min(1)),
  /** Phrases in page text that indicate a risky action has already completed. */
  riskyConfirmationPhrases: z.array(z.string().min(1)),
  /**
   * Requests that would change something are paused until you say yes.
   * "ask" holds any that are not known to be harmless, "risky" only those
   * that look like an order, payment, deletion or message, "off" none.
   */
  requests: z.enum(["ask", "risky", "off"]),
  /** Regular expressions (case-insensitive) for requests never to hold, tested against "METHOD url". */
  allowRequests: z.array(z.string().min(1)),
  /** The only folder uploadFile may read from. Paths are resolved inside it. */
  uploadDir: z.string().min(1),
});

/** The two about requests may be left out in code written before there was a request guard: it then asks. */
export type SafetyPolicy = Omit<z.infer<typeof SafetyPolicySchema>, "requests" | "allowRequests"> & Partial<Pick<z.infer<typeof SafetyPolicySchema>, "requests" | "allowRequests">>;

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
  allowFileUrls: false,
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
    "delete repository",
    "remove account",
    "close account",
    "deactivate",
    "terminate",
    "wipe",
    "transfer",
    "send money",
    "donate",
    "submit order",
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
  requests: "ask",
  allowRequests: [],
  uploadDir: "./uploads",
};

/** The policy file's shape: every field optional, lists added to the defaults. */
const PolicyFileSchema = SafetyPolicySchema.partial().extend({
  /** Use the file's lists instead of adding them to the defaults. */
  replaceDefaults: z.boolean().optional(),
}).strict();

const LIST_FIELDS = ["allowedDomains", "riskyKeywords", "riskyUrlPatterns", "riskyConfirmationPhrases", "allowRequests"] as const;

/**
 * Loads the safety policy and logs where it came from.
 *
 * Which file: the one passed in, else ORBIT_POLICY, else ./orbit.policy.json.
 * A file passed in or named by ORBIT_POLICY must exist; only the default
 * location may be missing, and then the built-in defaults apply.
 *
 * Lists in the file are added to the defaults, so a policy that allows one
 * more site cannot quietly drop the default risky keywords. Set
 * "replaceDefaults": true to use only the file's lists.
 */
export function loadPolicy(file?: string, defaultFile = "orbit.policy.json"): SafetyPolicy {
  const named = file ?? process.env.ORBIT_POLICY;
  const resolved = path.resolve(named ?? defaultFile);
  if (!fs.existsSync(resolved)) {
    if (named) {
      const from = file ? "" : " (from ORBIT_POLICY)";
      throw new Error(`Safety policy file not found: ${resolved}${from}`);
    }
    logger.info(`Policy: built-in defaults (no ${defaultFile} in ${process.cwd()})`);
    return DEFAULT_POLICY;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(resolved, "utf-8"));
  } catch (err) {
    throw new Error(`Could not parse safety policy ${resolved}: ${(err as Error).message}`);
  }

  const parsed = PolicyFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(file)"}: ${i.message}`).join("; ");
    throw new Error(`Invalid safety policy ${resolved}: ${issues}`);
  }

  const { replaceDefaults, ...fields } = parsed.data;
  const policy: SafetyPolicy = { ...DEFAULT_POLICY, ...fields };
  if (!replaceDefaults) {
    for (const key of LIST_FIELDS) {
      if (fields[key]) policy[key] = [...new Set([...(DEFAULT_POLICY[key] ?? []), ...fields[key]!])];
    }
  }
  logger.info(`Policy: ${resolved}${replaceDefaults ? " (replaces the defaults)" : " (added to the defaults)"}`);
  return policy;
}
