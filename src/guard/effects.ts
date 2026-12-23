// ──────────────────────────────────────────────────
//  Orbit – What a request does
//  Decides, from the request itself, whether sending it could change
//  something the user cares about, and puts it into words for the
//  approval question. The button that caused it plays no part: "Continue"
//  and "Buy now" send the same order.
//
//  Pure functions; RequestGuard does the holding.
// ──────────────────────────────────────────────────

import { normalizeWords } from "../agent/Guardrails";

export interface OutgoingRequest {
  method:       string;
  url:          string;
  /** The body as text, or null when there is none or it cannot be read. */
  body:         string | null;
  contentType?: string;
  /** The body exists but could not be read (a file upload, a stream). */
  unreadable?:  boolean;
}

/**
 * input: the agent has just clicked, typed or pressed something.
 * load:  a page is loading, so what it sends is most likely its own housekeeping.
 */
export type Phase = "input" | "load";

export interface EffectRules {
  /** ask: hold anything not known to be harmless. risky: hold only what looks like an order, payment or deletion. */
  mode?:          "ask" | "risky" | "off";
  /** Regular expressions tested against "METHOD url"; a match is never held. */
  allowRequests?: string[];
  riskyKeywords?: string[];
}

export type Verdict =
  | { hold: false; why: string }
  | { hold: true; kind: EffectKind; why: string };

export type EffectKind = "order" | "payment" | "deletion" | "message" | "permission" | "change";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);

/** Hosts that only collect usage data or errors. */
const TELEMETRY_HOSTS = /(^|\.)(google-analytics\.com|analytics\.google\.com|googletagmanager\.com|doubleclick\.net|segment\.(io|com)|mixpanel\.com|amplitude\.com|sentry\.io|hotjar\.(io|com)|clarity\.ms|datadoghq\.(com|eu)|nr-data\.net|fullstory\.com|plausible\.io|cloudflareinsights\.com|bugsnag\.com|posthog\.com)$/;
const TELEMETRY_PATH = /\b(analytics|telemetry|beacon|collect|rum|metrics|csp report|web vitals|pageview|impression|heartbeat|ping)\b/;

/** What the last words of a path say when the request only reads or checks something. */
const READS = /\b(search|query|suggest|suggestions|autocomplete|typeahead|filter|lookup|find|list|validate|validation|check|estimate|quote|preview|calculate|availability|draft|autosave)$/;
const SIGN_IN = /\b(login|log in|signin|sign in|logout|signout|sessions?|authenticate|auth|oauth|token|refresh|csrf|otp|verify)\b/;
const CART = /\b(cart|basket|bag|wishlist|favou?rites?)\b/;

/** Path words that name the effect, strongest first. */
const KINDS: [EffectKind, RegExp][] = [
  ["payment",  /\b(pay|payments?|charge|charges|transfers?|withdraw|withdrawal|payout|donate|donations?|refund|billing|invoice)\b/],
  ["order",    /\b(orders?|checkout|check out|purchases?|buy|place order|book|bookings?|reserve|reservations?|subscribe|subscriptions?)\b/],
  ["deletion", /\b(delete|destroy|remove|deactivate|terminate|close account|wipe|purge|cancel|unsubscribe)\b/],
  ["permission", /\b(authorize|authorise|consent|grant|approve|permissions?)\b/],
  ["message",  /\b(send|messages?|mail|email|publish|post|comments?|reply|share|invite|tweet)\b/],
];

/** Fields that say what a request is for: {"action":"placeOrder"}, _method=delete, operationName. */
const INTENT_KEYS = /^(action|_?method|op|operation|operationname|intent|cmd|command|mutation|step)$/i;

/** Decides whether to hold a request until the user has seen it. */
export function classify(request: OutgoingRequest, phase: Phase, rules: EffectRules = {}): Verdict {
  const method = request.method.toUpperCase();
  if (rules.mode === "off") return pass("the request guard is off");
  if (SAFE_METHODS.has(method)) return pass("it only reads");

  let url: URL;
  try { url = new URL(request.url); } catch { return hold("change", "its address could not be read"); }
  if ((rules.allowRequests ?? []).some((source) => new RegExp(source, "i").test(`${method} ${request.url}`))) {
    return pass("the policy allows it");
  }
  if (TELEMETRY_HOSTS.test(url.hostname.toLowerCase())) return pass("it is usage data");

  const path = normalizeWords(decode(url.pathname));
  const fields = readFields(request);
  // Only fields that name an operation count, not every value: a search for "buy laptop" is a search.
  const intents = normalizeWords([...fields, ...[...url.searchParams].map(([key, value]) => ({ key, value }))]
    .filter((f) => INTENT_KEYS.test(lastKey(f.key))).map((f) => f.value).join(" / "));

  const graphql = graphqlOperation(request, fields);
  if (graphql?.type === "query") return pass("it is a GraphQL query");

  const intentKind = kindOf(`${intents} ${graphql ? normalizeWords(graphql.name) : ""}`, rules);
  if (intentKind) return hold(intentKind, "of the operation it names");

  const pathKind = kindOf(path, rules);
  const cart = CART.test(path);
  if (READS.test(path)) return pass("it looks something up");
  // Taking something out of a cart is as harmless as putting it in; ordering what is in it is not.
  if (cart && pathKind !== "order" && pathKind !== "payment") return pass("it changes the cart, which can be undone");
  if (pathKind) return hold(pathKind, "of its address");
  if (method === "DELETE") return hold("deletion", "it is a DELETE request");
  if (hasPaymentFields(fields)) return hold("payment", "it carries payment details");
  if (SIGN_IN.test(path)) return pass("it signs in or out");
  if (TELEMETRY_PATH.test(path)) return pass("it is usage data");

  if (rules.mode === "risky") return pass("nothing in it looks like an order, payment or deletion");
  if (phase === "load") return pass("the page sent it while loading");
  return hold("change", "nothing shows that it is harmless");
}

const pass = (why: string): Verdict => ({ hold: false, why });
const hold = (kind: EffectKind, why: string): Verdict => ({ hold: true, kind, why });

function kindOf(words: string, rules: EffectRules): EffectKind | undefined {
  const known = KINDS.find(([, pattern]) => pattern.test(words))?.[0];
  if (known) return known;
  const padded = ` ${words} `;
  return (rules.riskyKeywords ?? []).some((k) => { const w = normalizeWords(k); return w !== "" && padded.includes(` ${w} `); }) ? "change" : undefined;
}

// ── Reading the body ──────────────────────────────

export interface Field { key: string; value: string }

/** The body's fields, flattened: {"items":[{"sku":"a"}]} gives items.0.sku = a. */
export function readFields({ body, contentType = "" }: OutgoingRequest): Field[] {
  if (!body) return [];
  const type = contentType.toLowerCase();
  if (type.includes("json") || /^\s*[[{]/.test(body)) {
    try { return flatten(JSON.parse(body)); } catch { /* not JSON after all */ }
  }
  if (type.includes("multipart/form-data")) {
    return [...body.matchAll(/name="([^"]*)"(; filename="([^"]*)")?[^\r\n]*(?:\r?\n[^\r\n]+)*\r?\n\r?\n([\s\S]*?)\r?\n--/g)]
      .map((m) => ({ key: m[1], value: m[3] !== undefined ? `file ${m[3]}` : m[4] }));
  }
  if (type.includes("urlencoded") || /^[^\s=&]+=[^\s]*$/.test(body)) {
    return [...new URLSearchParams(body)].map(([key, value]) => ({ key, value }));
  }
  return [{ key: "body", value: body }];
}

function flatten(value: unknown, prefix = "", depth = 0): Field[] {
  if (value !== null && typeof value === "object" && depth < 8) {
    return Object.entries(value).flatMap(([k, v]) => flatten(v, prefix ? `${prefix}.${k}` : k, depth + 1));
  }
  return [{ key: prefix || "body", value: typeof value === "string" ? value : JSON.stringify(value) ?? "" }];
}

const lastKey = (key: string) => key.split(".").filter((k) => !/^\d+$/.test(k)).pop() ?? key;

function hasPaymentFields(fields: Field[]): boolean {
  return fields.some((f) => /\b(card ?number|cardnumber|cc ?number|cvv|cvc|iban|payment ?method|account ?number|routing ?number)\b/.test(normalizeWords(f.key)));
}

function graphqlOperation(request: OutgoingRequest, fields: Field[]): { type: "query" | "mutation"; name: string } | undefined {
  const documents = fields.filter((f) => lastKey(f.key) === "query" && /^\s*(#[^\n]*\n\s*)*(query|mutation|subscription|fragment|\{)[^]*\{/.test(f.value.replace(/^\s*\{/, "query {"))).map((f) => f.value);
  if (!documents.length) return undefined;
  // A batch, or a document with several operations, is a mutation if any part is.
  const mutation = documents.map((d) => /(?:^|[}\s])mutation\b\s*(\w*)[^{]*\{\s*(?:\w+\s*:\s*)?(\w+)/.exec(d)).find(Boolean);
  return mutation ? { type: "mutation", name: `${mutation[1]} ${mutation[2]}` } : { type: "query", name: "" };
}

// ── Putting it into words ─────────────────────────

/** Never shown, even to the user: the question also goes to logs and traces. */
const PRIVATE = /\b(pass(word|wd|code)?|secret|token|csrf|xsrf|authenticity|cvv|cvc|card ?number|cardnumber|cc ?number|iban|ssn|pin|otp|api ?key|account ?number|routing ?number)\b/;
/** The fields worth showing first. */
const TELLING = /\b(item|items|product|name|title|sku|quantity|qty|total|amount|price|currency|to|recipient|email|address|plan|account|subject|message|text|date|id|action)\b/;
const SHOWN_FIELDS = 6;

const NOUN: Record<EffectKind, string> = {
  order: "an order", payment: "a payment", deletion: "a deletion", message: "a message", permission: "a permission", change: "a change",
};

/** "sends an order to shop.com", for the reason line. */
export const effectPhrase = (kind: EffectKind, url: string) => `sends ${NOUN[kind]} to ${hostOf(url)}`;

/**
 * The request in one line: "POST /api/orders · item: Aero 13 · total: 899".
 * Everything in it was written by the page, so it is cut to size and has
 * control characters removed; what is left out is counted, not dropped quietly.
 */
export function describeRequest(request: OutgoingRequest, mask: (text: string) => string = (t) => t): string {
  const url = (() => { try { return new URL(request.url); } catch { return undefined; } })();
  const parts = [`${request.method.toUpperCase()} ${tidy(mask(url ? decode(url.pathname) + url.search : request.url), 80)}`];
  const fields = readFields(request).filter((f) => f.value !== "" && f.value !== "null");
  const ranked = fields.map((f, i) => ({ ...f, i, rank: TELLING.test(normalizeWords(lastKey(f.key))) ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i);
  for (const f of ranked.slice(0, SHOWN_FIELDS)) {
    const value = PRIVATE.test(normalizeWords(f.key)) ? "••••••" : tidy(mask(f.value), 48);
    parts.push(`${tidy(mask(lastKey(f.key)), 24)}: ${value}`);
  }
  if (ranked.length > SHOWN_FIELDS) parts.push(`+${ranked.length - SHOWN_FIELDS} more fields`);
  if (request.unreadable) parts.push("with contents Orbit cannot read (a file, for example)");
  return parts.join(" · ");
}

export function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return "an unreadable address"; }
}

/** One line, no control or direction-changing characters, cut to max. */
function tidy(text: string, max: number): string {
  const line = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").replace(/\s+/g, " ").replace(/·/g, ".").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function decode(text: string): string {
  try { return decodeURIComponent(text); } catch { return text; }
}
