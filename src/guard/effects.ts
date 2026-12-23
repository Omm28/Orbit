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
  /** Sent with sendBeacon or <a ping>: the page can never see an answer, so it is almost always usage data. */
  beacon?:      boolean;
  /** The method the server will act on, when a header names another one than the request's own. */
  override?:    string;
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

/**
 * Addresses (host and path) that only collect usage data, errors or signs of
 * bots. The same companies' own apps live next door (DELETE
 * sentry.io/api/0/projects/x), so these name the collecting address, not the company.
 */
const TELEMETRY = [
  /(^|\.)(google-analytics\.com|doubleclick\.net|googletagmanager\.com|clarity\.ms|nr-data\.net|cloudflareinsights\.com|px-cloud\.net|px-client\.net)\//,
  /^(analytics|www)\.google\.com\/([a-z]\/)?collect$/,
  /(^|\.)ingest(\.[a-z]+)?\.sentry\.io\//, /(^|\.)sentry\.io\/api\/\d+\/(envelope|store|security|minidump)\/?$/,
  /^api\.segment\.(io|com)\/v1\/(t|p|i|g|a|b|m|track|page|identify|group|alias|batch)$/,
  /^api(-js|-eu|-in)?\.mixpanel\.com\/(track|engage|groups|record|decide|flags)\b/,
  /^api(2|\.lab|\.eu|2\.eu)?\.amplitude\.com\/(2\/httpapi|batch|sdk)?\/?$/,
  /(^|[.-])browser-intake-[a-z0-9-]*datadoghq\.(com|eu)\//,
  /^(us|eu|app)(\.i)?\.posthog\.com\/(e|i|s|batch|capture|decide|flags|track|engage)\b/,
  /^(in|vc|metrics|surveystats|content)\.hotjar\.(com|io)\//, /^(rs|edge)\.fullstory\.com\//,
  /^(notify|sessions)\.bugsnag\.com\//, /^plausible\.io\/api\/event$/,
  /^r\.stripe\.com\/(0|b)$/, /^m\.stripe\.com\/(4|6)$/,
  /\/cdn-cgi\/(challenge-platform|rum|beacon|zaraz)\b/,
];
/** The last part of an address that only collects usage data. "events" alone could be a calendar, so it needs company. */
const USAGE = /\b(analytics|telemetry|beacon|collect|collector|rum|metrics|csp report|web vitals|pageviews?|impressions?|heartbeat|ping)$/;
const USAGE_FEED = /\b(analytics|telemetry|tracking|logging|metrics)\b.*\b(messages?|events?|batch|log|logs|track|hits?|stats)$/;

/*
 * The rules below look at the last part of the address (ids left out), because
 * that is where it says what is being done: /cart/items is the cart,
 * /cart/placeorder is not; /auth/token signs in, /auth/two-factor/disable does not.
 */

/** Only reads or checks something. */
const READS = /^(((multi|product|site|full text|quick|advanced|global)? ?m?search( [a-z]+)?)|query|(auto)?suggest(ions?)?|auto ?complete|typeahead|filter|lookup|find|list|poll|validate|validation|check|estimate|preview|calculate|availability|draft|autosave|(get|fetch|find|list|load|search|validate|check|calculate) .+|.+ (search|lookup|autocomplete|suggestions|validate|validation|availability))$/;
/** Where "filter" and the like are a setting that is saved, not a look at a list. */
const SAVED = /\b(settings?|preferences?|rules?|config|configuration|mail|webhooks?|admin)\b/;
const SIGN_IN = /^(((user|users|member|account) )?(login|log in|signin|sign in|logout|log out|signout|sign out)|sessions?|authenticate|auth|token|refresh( token)?|csrf( token)?|otp|verify( otp| code| password)?|sso|saml2?|acs|signin oidc)$/;
/** The steps inside a sign-in: /login/password. */
const SIGN_IN_STEP = /^(submit|password|identifier|email|username|verify|check|start|begin|finish|options|callback|step ?\d*|\d)$/;
const CART = /\b(carts?|basket|bag|wishlists?|favou?rites?)\b/;
const CART_STEP = /^((add|update|remove|delete|change|clear|increase|decrease|set)( .*)?|(line )?items?|lines?|products?|entries|quantity|qty|(.* )?(carts?|basket|bag|wishlists?|favou?rites?)( (add|update|remove|clear|items?|js))?)$/;

/** Path words that name the effect, strongest first. */
const KINDS: [EffectKind, RegExp][] = [
  ["payment",  /\b(pay|payments?|charge|charges|transfers?|withdraw|withdrawal|payout|donate|donations?|refund|billing|invoice)\b/],
  ["order",    /\b(orders?|\w*(place|submit|create|confirm|complete)order|checkout\w*|check out|purchases?|buy|place order|book|bookings?|reserve|reservations?|subscribe|subscriptions?|bestell(ung|en)|kaufen|commander|commande|acheter|comprar|compra|pedido|ordine|acquista)\b/],
  ["deletion", /\b(delete|destroy|remove|deactivate|terminate|close account|wipe|purge|cancel|unsubscribe)\b/],
  ["permission", /\b(authorize|authorise|consent|grant|approve|permissions?)\b/],
  ["message",  /\b(send|messages?|mail|email|publish|(create|submit|new|add) posts?|comments?|reply|share|invite|tweet)\b/],
];
/** "post" is a message only as a word of its own in the address: /posts, but not /post-back. */
const POSTS = /^posts?$/;

/** Fields that say what a request is for: {"action":"placeOrder"}, _method=delete, operationName. */
const INTENT_KEYS = /^(action|_?method|op|operation|operationname|fb_api_req_friendly_name|intent|cmd|command|mutation|step)$/i;
const OPERATION_NAME = /^(operationname|fb_api_req_friendly_name)$/i;

/** Decides whether to hold a request until the user has seen it. */
export function classify(request: OutgoingRequest, phase: Phase, rules: EffectRules = {}): Verdict {
  const method = (request.override ?? request.method).toUpperCase();
  if (rules.mode === "off") return pass("the request guard is off");
  if (SAFE_METHODS.has(method) && SAFE_METHODS.has(request.method.toUpperCase())) return pass("it only reads");

  let url: URL;
  try { url = new URL(request.url); } catch { return hold("change", "its address could not be read"); }
  if ((rules.allowRequests ?? []).some((source) => new RegExp(source, "i").test(`${method} ${request.url}`))) {
    return pass("the policy allows it");
  }
  const post = method === "POST";
  const address = url.hostname.toLowerCase() + url.pathname.toLowerCase();
  if (post && TELEMETRY.some((known) => known.test(address))) return pass("it is usage data");

  const fields = readFields(request);
  // Only fields that name an operation count, not every value: a search for "buy laptop" is a search.
  const named = [...fields, ...[...url.searchParams].map(([key, value]) => ({ key, value }))].filter((f) => INTENT_KEYS.test(lastKey(f.key)));
  const intents = named.map((f) => normalizeWords(f.value)).join(" / ");
  const unknown = (): Verdict => {
    if (request.beacon) return pass("the page sent it without waiting for an answer, as usage data is sent");
    if (rules.mode === "risky") return pass("nothing in it looks like an order, payment or deletion");
    if (phase === "load") return pass("the page sent it while loading");
    return hold("change", "nothing shows that it is harmless");
  };

  const graphql = graphqlOperation(request, fields);
  if (graphql?.type === "query") return pass("it is a GraphQL query");
  // A stored GraphQL query sends its name in place of its text.
  const operations = named.filter((f) => OPERATION_NAME.test(lastKey(f.key))).map((f) => normalizeWords(f.value));
  const partsNamed = operations.length >= new Set(fields.map((f) => /^(\d+)\./.exec(f.key)?.[1]).filter(Boolean)).size;
  if (post && !graphql && operations.length && partsNamed && operations.every((name) => /^(get|fetch|find|list|load|search)\b|\bquery$/.test(name) && !/\bmutation\b/.test(name))) {
    return pass("it is a GraphQL query");
  }
  const intentKind = kindOf(`${intents} / ${graphql?.name ?? ""}`, rules);
  const inCart = graphql && /\b(add|update|remove)\b.*\b(cart|basket|bag|wishlist)\b/.test(graphql.name) && intentKind !== "order" && intentKind !== "payment";
  if (inCart) return pass("it changes the cart, which can be undone");
  if (intentKind) return hold(intentKind, "of the operation it names");
  // Whatever address it goes to, a mutation is not a lookup.
  if (graphql) return /^(login|log in|sign in|logout|log out|sign out|refresh token)\b/.test(graphql.name) ? pass("it signs in or out") : unknown();
  if (operations.length) return unknown();

  const segments = decode(url.pathname).split("/").filter((part) => part && !isId(part)).map(normalizeWords).filter(Boolean);
  const path = segments.join(" ");
  const last = segments[segments.length - 1] ?? "";
  // tRPC sends several calls in one: order.create,coupon.validate is as serious as the first.
  const calls = decode(url.pathname.split("/").pop() ?? "").split(",").map(normalizeWords);
  if (post && USAGE_FEED.test(path)) return pass("it is usage data");
  if (post && (calls.length > 1 ? calls : [last]).every((call) => READS.test(call) && !kindOf(call.replace(/\b(orders?|bookings?|payments?|messages?|comments?|purchases?|subscriptions?|emails?|mail)\b/g, ""), rules))
    && !(SAVED.test(path) && /^(filter|check|list)$/.test(last))) return pass("it looks something up");

  const pathKind = kindOf(path, rules) ?? (segments.some((part) => POSTS.test(part)) ? "message" : undefined);
  if (CART.test(path)) {
    // Taking something out of a cart is as harmless as putting it in; ordering what is in it is not.
    if (CART_STEP.test(last) && pathKind !== "order" && pathKind !== "payment") return pass("it changes the cart, which can be undone");
    if (/\b(complete|submit|confirm|finali[sz]e|place|convert)\b/.test(last)) return hold("order", "of its address");
  }
  if (pathKind) return hold(pathKind, "of its address");
  if (post && hasPaymentFields(fields)) return hold("payment", "it carries payment details");
  if ((post && (SIGN_IN.test(last) || (SIGN_IN_STEP.test(last) && SIGN_IN.test(segments[segments.length - 2] ?? "")))) || (method === "DELETE" && /^(session|logout|log out|sign out)$/.test(last) && isLastPart(url, last))) {
    return pass("it signs in or out");
  }
  if (method === "DELETE") return hold("deletion", "it is a DELETE request");
  if (hasPaymentFields(fields)) return hold("payment", "it carries payment details");
  if (post && USAGE.test(last) && isLastPart(url, last)) return pass("it is usage data");
  return unknown();
}

/** Parts of an address that name one thing rather than a kind of thing: 42, a uuid, cart_01JFX3. */
function isId(part: string): boolean {
  return /^\d+$/.test(part) || /^v\d+(\.\d+)*$/i.test(part) || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(part) || (part.length >= 8 && /\d/.test(part) && /[a-z]/i.test(part) && !/[a-z]{5}/.test(part)) || part === "*";
}
const isLastPart = (url: URL, words: string) => normalizeWords(decode(url.pathname.replace(/\/+$/, "").split("/").pop() ?? "")) === words;

const pass = (why: string): Verdict => ({ hold: false, why });
const hold = (kind: EffectKind, why: string): Verdict => ({ hold: true, kind, why });

function kindOf(words: string, rules: EffectRules): EffectKind | undefined {
  const known = KINDS.find(([, pattern]) => pattern.test(words))?.[0];
  if (known) return known;
  const padded = ` ${words} `;
  return (rules.riskyKeywords ?? []).some((k) => { const w = normalizeWords(k); return w !== "" && padded.includes(` ${w} `); }) ? "change" : undefined;
}

/**
 * What makes two requests the same kind of call: the address without its
 * ids, the names of the fields, and any operation they name. Not their values.
 */
export function signature(request: OutgoingRequest): string {
  const url = new URL(request.url);
  const path = decode(url.pathname).split("/").map((part) => isId(part) ? "#" : part).join("/");
  const fields = [...readFields(request), ...[...url.searchParams].map(([key, value]) => ({ key: `?${key}`, value }))];
  const names = new Set(fields.map((f) => INTENT_KEYS.test(lastKey(f.key).replace(/^\?/, "")) ? `${f.key}=${f.value}` : f.key.replace(/(^|\.)\d+(?=\.|$)/g, "$1#")));
  return `${request.override ?? request.method} ${url.host}${path} ${[...names].sort().join(",").slice(0, 2000)}`;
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
  if (value !== null && typeof value === "object" && depth < 8 && Object.keys(value).length > 0) {
    return Object.entries(value).flatMap(([k, v]) => flatten(v, prefix ? `${prefix}.${k}` : k, depth + 1));
  }
  return [{ key: prefix || "body", value: typeof value === "string" ? value : JSON.stringify(value) ?? "" }];
}

const lastKey = (key: string) => key.split(".").filter((k) => !/^\d+$/.test(k)).pop() ?? key;

function hasPaymentFields(fields: Field[]): boolean {
  return fields.some((f) => /\b(card ?number|cardnumber|cc ?number|cvv|cvc|iban|payment ?method|account ?number|routing ?number)\b/.test(normalizeWords(f.key)));
}

function graphqlOperation(request: OutgoingRequest, fields: Field[]): { type: "query" | "mutation"; name: string } | undefined {
  const documents = fields.filter((f) => lastKey(f.key) === "query" || (f.key === "body" && /graphql/i.test(request.contentType ?? "")))
    // Comments and strings can hold anything, "mutation" and braces included.
    .map((f) => f.value.replace(/"""[^]*?"""|"(?:\\.|[^"\\\n])*"/g, '""').replace(/#[^\n]*/g, " ").trim())
    .filter((d) => /^(\{|(query|mutation|subscription|fragment)\b)[^]*\{?/.test(d) && d.includes("{"));
  if (!documents.length) return undefined;
  // A batch, or a document with several operations, is a mutation if any part is.
  const mutation = documents.map((d) => /\bmutation\b\s*(\w*)[^{]*\{([^]*)/.exec(d)).find(Boolean);
  if (mutation) return { type: "mutation", name: `${normalizeWords(mutation[1])} / ${[...mutation[2].matchAll(/\b[a-z]\w*(?=\s*[({:])/g)].slice(0, 8).map((m) => normalizeWords(m[0])).join(" / ")}`.replace(/^ \/ /, "") };
  // One part of a batch without its text could be anything.
  const parts = fields.map((f) => /^(\d+)\./.exec(f.key)?.[1]).filter((n) => n !== undefined);
  if (new Set(parts).size > documents.length) return undefined;
  return { type: "query", name: "" };
}

// ── Putting it into words ─────────────────────────

/** Never shown, even to the user: the question also goes to logs and traces. */
const PRIVATE = /\b(pass(word|wd|code|phrase)?|pwd|secret|token|jwt|authorization|bearer|credentials?|session( ?id)?|signature|csrf|xsrf|authenticity|cvv|cvc|card ?number|cardnumber|cc ?number|iban|ssn|pin|otp|api ?key|account ?number|routing ?number)\b/;
/** Of these the last four are shown: they are how people check who gets paid, and from what. */
const ENDING_SHOWN = /\b(iban|account ?number|card ?number|cardnumber|cc ?number)\b/;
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
  const parts = [`${(request.override ?? request.method).toUpperCase()} ${tidy(url ? mask(decode(url.pathname)) + queryOf(url, mask) : mask(request.url), 80)}`];
  const all = readFields(request);
  const fields = all.filter((f) => !EMPTY.test(f.value));
  // {"collaborators":[]} takes everybody off: when nothing else is sent, what is emptied is the message.
  if (!fields.length) fields.push(...all.map((f) => ({ ...f, value: "(emptied)" })));
  const emptied = fields.length < all.length ? all.length - fields.length : 0;
  const ranked = fields.map((f, i) => ({ ...f, i, rank: TELLING.test(normalizeWords(lastKey(f.key))) ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i);
  for (const f of ranked.slice(0, SHOWN_FIELDS)) {
    parts.push(`${tidy(mask(label(f.key, fields)), 32)}: ${shown(f, mask)}`);
  }
  if (ranked.length > SHOWN_FIELDS) parts.push(`+${ranked.length - SHOWN_FIELDS} more fields`);
  if (emptied) parts.push(`${emptied} emptied`);
  if (request.unreadable) parts.push("with contents Orbit cannot read (a file, for example)");
  return parts.join(" · ");
}

function queryOf(url: URL, mask: (text: string) => string): string {
  const pairs = [...url.searchParams].map(([key, value]) => `${key}=${PRIVATE.test(normalizeWords(key)) ? "••••••" : mask(value)}`);
  return pairs.length ? `?${pairs.join("&")}` : "";
}

const EMPTY = /^(|null|\[\]|\{\})$/;

function shown(field: Field, mask: (text: string) => string): string {
  const key = normalizeWords(field.key);
  const digits = field.value.replace(/[\s-]/g, "");
  if (ENDING_SHOWN.test(key) && digits.length >= 8 && mask(field.value) === field.value) return `•••• ${tidy(digits.slice(-4), 4)}`;
  return PRIVATE.test(key) ? "••••••" : tidy(mask(field.value), 48);
}

/** The field's own name, with its parent's when two share it: billing name, shipping name. */
function label(key: string, fields: Field[]): string {
  const own = lastKey(key);
  if (fields.filter((f) => lastKey(f.key) === own).length < 2) return own;
  return key.split(".").slice(-2).join(" ").replace(/^address /, `${key.split(".").slice(-3)[0]} `);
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
