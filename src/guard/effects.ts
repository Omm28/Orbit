// ──────────────────────────────────────────────────
//  Orbit – What a request does
//  Decides, from the request itself, whether sending it could change
//  something the user cares about, and puts it into words for the
//  approval question. The button that caused it plays no part: "Continue"
//  and "Buy now" send the same order.
//
//  Pure functions; RequestGuard does the holding.
// ──────────────────────────────────────────────────

import { createHash } from "crypto";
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
  /** The operation, when a header names it (Next-Action, SOAPAction) and the address says nothing. */
  action?:      string;
  /** It goes to another company's site than the page's, without a key of the user's: an ad server, a chat widget. */
  foreign?:     boolean;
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
  /(^|\.)google\.com\/(rmkt|ccm|pagead|measurement)\/(\S*\/)?(collect|(1p-)?conversion)\b/, /^(www\.)?youtube\.com\/api\/stats\//, /^events\.mapbox\.com\//, /^px\.ads\.linkedin\.com\//, /^bat\.bing\.com\//, /^alb\.reddit\.com\/rp/,
  /^insight\.adsrvr\.org\/track\//, /(^|\.)(amazon-adsystem|the-ozone-project|rubiconproject|id5-sync|btloader|mediamelon)\.com\//, /(^|\.)permutive\.app\//,
  /^c2\.piano\.io\/xbuilder\/experience\//, /^pixels\.spotify\.com\//, /^prodregistryv2\.org\/v1\/rgstr$/, /\.splunkcloud\.com\/services\/collector\b/,
  /(^|\.)permutive\./, /^ingest\.quantummetric\.com\//, /^fundingchoicesmessages\.google\.com\//,
  // Sentry behind a site's own address.
  /\/api\/\d+\/envelope\/?$/,
  /\/cdn-cgi\/(challenge-platform|rum|beacon|zaraz)\b/,
];
/** The last part of an address that only collects usage data. "events" alone could be a calendar, so it needs company. */
const USAGE = /\b(analytics|telemetry|beacon|collect|collector|rum|metrics|csp report|web vitals|pageviews?|impressions?|heartbeat|ping|log events?|js errors?|multi ?track|event data)$/;
/** What is collected here is money. */
const OWED = /\b(debits?|debts?|dues|rent|fees?|loans?|tolls?|taxes)\b/;
/** Space for ads being auctioned while the page is read. "bid" alone could be the user's. */
const AD_AUCTION = /\b(open ?rtb\w*|prebid\w*|pbjs|rtb|hb bid|header (auction|bidding))\b/;
const USAGE_FEED = /\b(clickstream|eventing|perf(ormance)? log|mark conversions?)\b|\b(analytics|telemetry|(?<!\b(time|order|parcel|package|expense|habit|shipment) )tracking|logging|metrics)\b.*\b(messages?|events?|batch|log|logs|track|hits?|stats)$/;

/** Fields that describe the visitor or the visit. Two of them make a report of what somebody did, not a request to do it. */
const REPORT_FIELDS = [
  /^(event (name|id)|events?)$/, /^anonymous id$/, /^user agent$/, /^(page ?view( id)?|current page|full url|page url)$/, /^referr?er( url)?$/, /^insert id$/,
  /^(web vital|utm|viewport|screen (width|height|resolution))\b/, /^(client datetime|sent at|client timestamp)$/, /^(sequence id|measurement id)$/,
];
/** Fields somebody filled in: a bug report or a complaint, not a report of a visit. */
const WRITTEN = /^(description|comment|complaint|reason|feedback)$/;
/** Where such reports go. */
const REPORTS_TO = /\b(events?|monitor|sink|track(ing)?|reports?|pv)$/;

/*
 * The rules below look at the last part of the address (ids left out), because
 * that is where it says what is being done: /cart/items is the cart,
 * /cart/placeorder is not; /auth/token signs in, /auth/two-factor/disable does not.
 */

/** Only reads or checks something. */
const READS = new RegExp(`^(${[
  "((multi|product|site|full text|quick|advanced|global|web)? ?m?search( [a-z]+)?)", "quer(y|ies)", "run query", "(auto)?suggest(ions?)?", "auto ?complete", "typeahead",
  "filter", "lookup", "find", "list", "validate", "validation", "check", "estimate", "preview", "calculate", "availability", "draft", "autosave", "read( group)?", "listen channel",
  "(get|fetch|load|search|validate|calculate) .+", "find .+", "list [a-z ]*s", "query .+",
  "check (.+ )?(availability|exists?|emails?|usernames?|names?|stock|status|price|prices|coupon|zip|postcode|address|eligibility|inventory|delivery|shipping|session|auth|version|updates?)",
  ".+ (search|lookup|autocomplete|suggestions|validate|validation|availability)",
].join("|")})$`);
/** Look like the above, and are not: checking in, topping up a wallet, saving a search. */
const NOT_READS = /^(load (money|funds|cash|credits?|wallet|balance|(gift )?card)|find (and )?replace|get (premium|pro|plus|started|access|paid|it now)|(set|save|update|add|create|delete|remove|edit|change|toggle|enable|disable|clear|store|put|reset|mark|new|submit|apply)( .+)?)$/;
/** A name that begins like a look and goes on to do something: validate and submit, find one and update, get or create. */
const ALSO_ACTS = /\b(and|or) (?!(get|fetch|load|search|find|list|filter|sort|check|validate|count|query|read|return|view|preview|calculate|estimate)\b)|\b(submit|save|create|confirm|delete|remove|pay|upsert|modify|insert|publish|purchase|activate|deactivate)\b|\bitems? for sale$/;
/** Say what is done only together with what they are done to: /products/list reads, /api/list does not have to. */
const NEEDS_NOUN = /^(list|validate|validation|check|read)$/;
/** Operations of well-known site software that only read, or refresh what is on screen. */
const READ_CALLS = /^(heartbeat|eth (call|get .+|estimate gas|block number|chain id|gas price)|(conversations|users|channels|files|team|emoji) (history|list|info|replies|members|view)|sync record values.*|get refreshed fragments|update order review)$/;
/** Where "filter" and the like are a setting that is saved, not a look at a list. */
const SAVED = /\b(settings?|preferences?|rules?|config|configuration|mail|webhooks?|admin)\b/;
const SIGN_IN = /^(((user|users|member|account) )?(login|log in|signin|sign in|logout|log out|signout|sign out)|sessions?|authenticate|auth|token|refresh( token)?|csrf( token)?|otp|verify( otp| code| password)?|sso|saml2?|acs|signin oidc)$/;
/** Set a password or make a key rather than use one. */
const NEW_SECRET = /\b(new|current|old|repeat|confirm(ation)?|change)\b.*\bpass(word|code)\b|\bpass(word|code)\b.*\b(new|confirm(ation)?|repeat)\b/;
/** The steps inside a sign-in: /login/password. */
const SIGN_IN_STEP = /^(submit|password|identifier|email|username|verify|check|start|begin|finish|options|callback|step ?\d*|\d)$/;
const CART = /\b(carts?|basket|bag|wishlists?|favou?rites?)\b/;
const CART_STEP = /^((add|update|remove|delete|change|clear|increase|decrease|set)( .*)?|(line )?items?|lines?|products?|entries|quantity|qty|(.* )?(carts?|basket|bag|wishlists?|favou?rites?)( (add|update|remove|clear|items?|js))?)$/;

/** Path words that name the effect, strongest first. */
const KINDS: [EffectKind, RegExp][] = [
  ["payment",  /\b(pay|payments?|charges?|transfers?|withdraw|withdrawals?|payouts?|donate|donations?|refunds?|billing|invoices?|(make|submit|send|process|create|confirm)payment)\b/],
  ["order",    /\b(orders?|\w*(place|submit|create|confirm|complete)order|submit for completion|checkout\w*|check out|purchases?|buy|place order|book|bookings?|reserve|reservations?|subscribe|subscriptions?|bestell(ung|en)|kaufen|commander|commande|acheter|comprar|compra|pedido|ordine|acquista)\b/],
  ["deletion", /\b(delete|destroy|remove|deactivate|terminate|close account|wipe|purge|cancel|unsubscribe|(delete|remove|close|deactivate|cancel)(account|user|member|project|repo|order|post|file)s?)\b/],
  ["permission", /\b(authorize|authorise|consent|grant|approve|permissions?)\b/],
  ["message",  /\b(send(?! (\w+ )?events?\b)|messages?|mail|emails?|publish|(create|submit|new|add) posts?|comments?|repl(y|ies)|share|invit(e|es|ation|ations)|tweet)\b/],
];
/** "post" is a message only as a word of its own in the address: /posts, but not /post-back. */
const POSTS = /^posts?$/;

/** Fields that say what a request is for: {"action":"placeOrder"}, _method=delete, operationName. */
const INTENT_KEYS = /^(_?action|wc-ajax|_?method|op|operation|operationname|fb_api_req_friendly_name|intent|cmd|command|mutation|step)$/i;
const OPERATION_NAME = /^(operationname|persistedqueryname|fb_api_req_friendly_name)$/i;
/** Of INTENT_KEYS, those whose value is the whole operation and not a part of it. */
const WHOLE_INTENT = /^(_?action|wc-ajax|method|cmd|command|operation)$/i;
/** Fields that tell operations apart by an id or a code. */
const OPERATION_ID = /^(doc_?id|query_?(id|hash)|sha256hash|rpcids|type|__eventtarget)$/i;
/** A button that orders at once, whatever page it is on. */
const ORDERS_NOW = /\b((place|submit|confirm|complete|create) (the |my )?order|buy now|pay now)\b/;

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
  if (post && !graphql && operations.length && partsNamed && operations.every((name) => /^(get|fetch|find|list|load|search)\b|\bquery$/.test(name) && !/\bmutation\b/.test(name) && !acts(name))) {
    return pass("it is a GraphQL query");
  }
  // The one thing asked of a do-everything address (admin-ajax.php, a JSON-RPC server).
  const whole = named.filter((f) => WHOLE_INTENT.test(lastKey(f.key)) && !/^(get|post|call|execute)$/i.test(f.value)).map((f) => normalizeWords(f.value));
  if (post && !graphql && whole.length && !hasPaymentFields(fields)) {
    if (whole.every((name) => / |^heartbeat$/.test(name) && reads(name) && (READ_CALLS.test(name) || !kindOf(name, rules)))) return pass("it looks something up");
    if (whole.every((name) => /^(woocommerce )?add to cart$/.test(name))) return pass("it changes the cart, which can be undone");
  }
  const intentKind = kindOf(`${intents} / ${graphql?.names.join(" / ") ?? ""}`, rules);
  // One harmless part does not speak for the others.
  const inCart = graphql?.fields.length && graphql.fields.every((name) => CART.test(name) && /\b(add|update|remove|create|lines?|items?)\b/.test(name)) && intentKind !== "order" && intentKind !== "payment";
  if (inCart && !hasPaymentFields(fields)) return pass("it changes the cart, which can be undone");
  if (intentKind) return hold(intentKind, "of the operation it names");
  if ((graphql || operations.length) && hasPaymentFields(fields)) return hold("payment", "it carries payment details");
  // Whatever address it goes to, a mutation is not a lookup.
  if (graphql) return graphql.fields.length && graphql.fields.every((name) => /^(login|log in|sign in|logout|log out|sign out|refresh token)$/.test(name)) ? pass("it signs in or out") : unknown();
  if (operations.length) return unknown();

  if (fields.some((f) => ORDERS_NOW.test(normalizeWords(lastKey(f.key))))) return hold("order", "of the button it names");

  // Some frameworks send everything to the address of the page, and name what is to be done elsewhere.
  const pageAction = actionOnPage(request, url, fields);
  const segments = decode(url.pathname).split("/").filter((part) => part && !isId(part)).map(normalizeWords).filter(Boolean);
  // Signing in is the one thing a sign-in page's own action can be recognised by: it carries a password.
  if (post && pageAction === UNNAMED && SIGN_IN.test(segments[segments.length - 1] ?? "") && fields.some((f) => /\bpassword\b/.test(normalizeWords(f.key))) && !setsSecret(fields)) return pass("it signs in or out");
  if (pageAction) segments.push(pageAction);
  const path = segments.join(" ");
  const last = segments[segments.length - 1] ?? "";
  // tRPC sends several calls in one: order.create,coupon.validate is as serious as the first.
  const calls = decode(url.pathname.split("/").pop() ?? "").split(",").map(normalizeWords);
  if (post && !pageAction && USAGE_FEED.test(path) && [undefined, "message"].includes(kindOf(path, rules))) return pass("it is usage data");
  if (post && !pageAction && (isAnalyticsFormat(url, fields) || (request.foreign && (AD_AUCTION.test(`${path} ${normalizeWords(decode(url.search))}`) || sellsAds(fields))))) return pass("it is usage data");
  // Shopify asks this on every page, to know which button to draw.
  if (post && path === "shopify pay accelerated checkout" && fields.length < 2) return pass("it looks something up");
  if (post && !pageAction && REPORTS_TO.test(last) && isReport(fields) && !/\b(calendars?|schedule|agenda)\b/.test(path) && !fields.some((f) => WRITTEN.test(normalizeWords(lastKey(f.key))))) return pass("it is usage data");
  if (post && last === "poll" && /\b(message bus|comet|long ?poll(ing)?)\b/.test(path)) return pass("it waits for news");
  // Said about something of the user's rather than asked: {"available":false}, {"name":"My query"}.
  const sets = (/\bavailability$/.test(last) && fields.some((f) => /^(is )?(available|enabled|open|active)$/.test(normalizeWords(lastKey(f.key))))) || (last === "queries" && fields.some((f) => /^(name|title)$/i.test(f.key)));
  if (post && !sets && (calls.length > 1 ? calls : [last]).every((call) => reads(call) && !kindOf(call.replace(/\b(orders?|bookings?|payments?|messages?|comments?|purchases?|subscriptions?|emails?|mail)\b/g, ""), rules))
    && !(SAVED.test(path) && /^(filter|check|list)$/.test(last))
    && !(NEEDS_NOUN.test(last) && (!segments.slice(0, -1).some((part) => !/^(api|rest|rpc|ajax|v\d+)$/.test(part)) || /\b(invoices?|payments?|transfers?)\b/.test(path)))) return pass("it looks something up");

  const pathKind = kindOf(path, rules) ?? (segments.some((part) => POSTS.test(part)) ? "message" : undefined);
  if (CART.test(path)) {
    if (hasPaymentFields(fields)) return hold("payment", "it carries payment details");
    // One entry can be put back. A whole list of favourites cannot.
    if (method === "DELETE" && (/\bwishlists?$/.test(last) || (/\bfavou?rites?$/.test(last) && isLastPart(url, last)))) return hold("deletion", "it is a DELETE request");
    // Taking something out of a cart is as harmless as putting it in; ordering what is in it is not.
    if (CART_STEP.test(last) && pathKind !== "order" && pathKind !== "payment") return pass("it changes the cart, which can be undone");
    if (/\b(complete|submit|confirm|finali[sz]e|place|convert)\b/.test(last)) return hold("order", "of its address");
  }
  if (pathKind) return hold(pathKind, "of its address");
  if (post && hasPaymentFields(fields)) return hold("payment", "it carries payment details");
  const signsIn = SIGN_IN.test(last) && !(last === "token" && !fields.concat([...url.searchParams].map(([key, value]) => ({ key, value }))).some((f) => /\b(grant type|password|refresh( token)?)\b/.test(normalizeWords(f.key))) && !/\b(oauth2?|auth|login|connect|identity|sso)\b/.test(path));
  // The code that signs somebody in also releases a payment, and a session can be an hour with a coach.
  const releases = /\b(transactions?|wires?|3ds|remittances?|withdraw\w*|deposits?|cards?|signing|contracts?|documents?)\b/.test(path)
    || (/^sessions?$/.test(last) && fields.some((f) => /^(date|start( (time|date|at))?|end( (time|date|at))?|price|amount|duration|coach|slot)$/.test(normalizeWords(lastKey(f.key)))));
  // /login/password is a step; /auth/password changes one.
  const signInStep = SIGN_IN_STEP.test(last) && SIGN_IN.test(segments[segments.length - 2] ?? "") && !(last === "password" && /^(auth|token|sessions?)$/.test(segments[segments.length - 2]));
  if (setsSecret(fields)) return hold("change", "it sets a new password");
  if ((post && !releases && (signsIn || signInStep)) || (method === "DELETE" && /^(session|logout|log out|sign out)$/.test(last) && isLastPart(url, last))) {
    return pass("it signs in or out");
  }
  if (method === "DELETE") return hold("deletion", "it is a DELETE request");
  if (hasPaymentFields(fields)) return hold("payment", "it carries payment details");
  if (/^roles?$/.test(last) || grantsAccess(fields, path)) return hold("permission", "it changes who may do what");
  if (post && !pageAction && USAGE.test(last) && isLastPart(url, last) && !(last === "collect" && (OWED.test(path) || fields.some((f) => /^(amount|total)$/.test(normalizeWords(lastKey(f.key))))))) return pass("it is usage data");
  return unknown();
}

const isReport = (fields: Field[]) => {
  const names = new Set(fields.map((f) => normalizeWords(lastKey(f.key))));
  return REPORT_FIELDS.filter((pattern) => [...names].some((name) => pattern.test(name))).length >= 2;
};
/** Who may see or do something. "role" is also a chat message's sender and a button's name, so it needs an address about people. */
const grantsAccess = (fields: Field[], path: string) => fields.some(({ key, value }) => {
  const name = normalizeWords(lastKey(key));
  return (name === "visibility" && /^(public|private|unlisted|internal|everyone|anyone|organi[sz]ation|members|link)$/i.test(value))
    || /^(is (public|admin|owner)|permission level|access level|permissions?)$/.test(name)
    || (/^(new )?roles?$/.test(name) && /\b(members?|users?|teams?|collaborators?|accounts?|staff|organi[sz]ations?|orgs?|workspaces?)\b/.test(path));
});
/** The OpenRTB format, and what header bidding sends. */
const sellsAds = (fields: Field[]) => fields.some((f) => /(^|\.)(adServerCurrency|adUnits?|adUnitCode)(\.|$)/i.test(f.key))
  || (fields.some((f) => f.key.startsWith("imp.0.")) && fields.some((f) => f.key.startsWith("site.")));

/** Google Analytics, Snowplow and Akamai's bot check are often served from a site's own address, but keep their format. */
const isAnalyticsFormat = (url: URL, fields: Field[]) =>
  (/^(G|GT|UA|AW|DC)-/.test(url.searchParams.get("tid") ?? "") && url.searchParams.has("v"))
  || (url.searchParams.has("gtm") && url.searchParams.has("v"))
  || fields.some((f) => f.key === "schema" && f.value.startsWith("iglu:com.snowplowanalytics."))
  || (fields.length === 1 && fields[0].key === "sensor_data");

const acts = (words: string) => NOT_READS.test(words) || ALSO_ACTS.test(words);
const reads = (words: string) => READ_CALLS.test(words) || (READS.test(words) && !acts(words));
const setsSecret = (fields: Field[]) => fields.some((f) => NEW_SECRET.test(normalizeWords(lastKey(f.key))));

const UNNAMED = "page action";

/**
 * What a request does when it goes to the address of the page it is on:
 * /cart?/placeOrder (SvelteKit), a Next-Action header, __EVENTTARGET
 * (ASP.NET). The address then says where the user is, not what is done.
 */
function actionOnPage(request: OutgoingRequest, url: URL, fields: Field[]): string | undefined {
  const own = [...url.searchParams.keys()].find((key) => key.startsWith("/"));
  if (own) return normalizeWords(own) || UNNAMED;
  const name = (text: string) => normalizeWords(text.split(/[$/#:]/).pop() ?? "").replace(/^(btn|button|lnk|link|lb|cmd) | (btn|button|link)$/g, "") || UNNAMED;
  if (request.action) return isOpaque(request.action) ? UNNAMED : name(request.action);
  if (fields.some((f) => /^(\d+_)?\$ACTION_/.test(f.key))) return UNNAMED;
  if (fields.some((f) => f.key === "__VIEWSTATE" || f.key === "__EVENTTARGET")) {
    const button = fields.find((f) => f.key === "__EVENTTARGET" && f.value)?.value ?? fields.find((f) => /btn|button|submit/i.test(f.key) && !f.key.startsWith("__"))?.key;
    return button ? name(button) : UNNAMED;
  }
  return undefined;
}

const isOpaque = (text: string) => /^[0-9a-f]{16,}$/i.test(text) || (text.length >= 24 && /\d/.test(text) && !/[\s/:.]/.test(text));

/** What a page's own confirm() is about, or undefined when the policy does not want to be asked about it. */
export function dialogEffect(message: string, rules: EffectRules = {}): EffectKind | undefined {
  if (rules.mode === "off") return undefined;
  return kindOf(normalizeWords(message), rules) ?? (rules.mode === "risky" ? undefined : "change");
}

/** Words of the page, quoted for a question. */
export const quote = (text: string, mask: (text: string) => string = (t) => t) => `"${tidy(mask(text), 120).replace(/"/g, "'")}"`;

/** Parts of an address that name one thing rather than a kind of thing: 42, a uuid, cart_01JFX3. */
function isId(part: string): boolean {
  return /^\d+$/.test(part) || /^v\d+(\.\d+)*$/i.test(part) || /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(part) || (part.length >= 8 && /\d/.test(part) && /[a-z]/i.test(part) && !/[a-z]{5}/.test(part)) || part === "*";
}
const isLastPart = (url: URL, words: string) => normalizeWords(decode(url.pathname.replace(/\/+$/, "").split("/").pop() ?? "")) === words;

const pass = (why: string): Verdict => ({ hold: false, why });
const hold = (kind: EffectKind, why: string): Verdict => ({ hold: true, kind, why });

export function kindOf(words: string, rules: EffectRules): EffectKind | undefined {
  const known = KINDS.find(([, pattern]) => pattern.test(words))?.[0];
  if (known) return known;
  const padded = ` ${words} `;
  return (rules.riskyKeywords ?? []).some((k) => { const w = normalizeWords(k); return w !== "" && padded.includes(` ${w} `); }) ? "change" : undefined;
}

/**
 * What makes two requests the same call: the address, the fields and what is
 * in them, apart from what changes each time a page repeats itself (numbers,
 * ids, long codes). Values count because many sites have one address for
 * everything: {"type":"project.get"} says nothing about {"type":"project.delete"}.
 * Usage reports differ every time and still are the same, so for them the
 * address and the operation count. What goes to another company without the
 * user's key can hardly change anything of theirs: the same goes for that.
 */
export function signature(request: OutgoingRequest): string {
  const url = new URL(request.url);
  const body = readFields(request);
  const report = isReport(body);
  const path = decode(url.pathname).split("/").map((part) => isId(part) && (report || request.foreign || !/^\d+$/.test(part)) ? "#" : part).join("/");
  const fields = [...body, ...[...url.searchParams].map(([key, value]) => ({ key: `?${key}`, value }))];
  const seen = new Set(fields.flatMap((f) => {
    const own = lastKey(f.key).replace(/^\?/, "");
    const names = INTENT_KEYS.test(own) || OPERATION_ID.test(own) || own === "query";
    if ((report || request.foreign) && !names) return [];
    const key = f.key.replace(/(^|\.)\d+(?=\.|$)/g, "$1#");
    return `${key}=${names || (isAmount(f.value) && !TICKS.test(normalizeWords(lastKey(f.key)))) ? f.value : withoutTicks(f.value)}`;
  }));
  const contents = createHash("sha256").update(JSON.stringify([...seen].sort())).digest("hex");
  return `${request.override ?? request.method} ${url.host}${path} ${request.action ?? ""} ${request.unreadable ? "?" : ""}${contents}`;
}

/** Two addresses of one site: app.notion.com and www.notion.com. When in doubt, yes. */
export function sameSite(a: string, b: string): boolean {
  const site = (url: string) => {
    const parts = new URL(url).hostname.split(".");
    const long = parts.length > 2 && parts[parts.length - 1].length === 2 && parts[parts.length - 2].length <= 3;
    return parts.slice(long ? -3 : -2).join(".");
  };
  try { return site(a) === site(b); } catch { return true; }
}

/** A plain number is a setting ({"daily":100}) unless its name says that it counts or measures something. */
const isAmount = (value: string) => /^-?\d{1,9}(\.\d+)?$/.test(value);
const TICKS = /^[a-z]$|\b(time|times|timestamp|ts|t|at|now|seq|sequence|index|idx|offset|cursor|position|count|counter|tick|ticks|duration|elapsed|latency|delay|ms|nonce|random|rand|x|y|w|h|width|height|top|left|bytes|depth|fps|ago)$|\b(time|timestamp|count|duration|latency|scroll|viewport|screen|perf|performance|metric|metrics)\b/;
/** A value without the parts that differ each time: ids, long codes, numbers. */
const withoutTicks = (value: string) => value.replace(/[A-Za-z0-9+/_=-]{24,}/g, (code) => /\d/.test(code) ? "#" : code).replace(/\d+/g, "#");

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

export function hasPaymentFields(fields: Field[]): boolean {
  return fields.some((f) => /\b(card ?number|cardnumber|cc ?number|cvv|cvc|iban|payment ?method|account ?number|routing ?number)\b/.test(normalizeWords(f.key)));
}

function graphqlOperation(request: OutgoingRequest, fields: Field[]): { type: "query" | "mutation"; names: string[]; fields: string[] } | undefined {
  const documents = fields.filter((f) => lastKey(f.key) === "query" || (f.key === "body" && /graphql/i.test(request.contentType ?? "")))
    // Comments and strings can hold anything, "mutation" and braces included.
    .map((f) => f.value.replace(/"""[^]*?"""|"(?:\\.|[^"\\\n])*"/g, '""').replace(/#[^\n]*/g, " ").trim())
    .filter((d) => /^(\{|(query|mutation|subscription|fragment)\b)[^]*\{?/.test(d) && d.includes("{"));
  if (!documents.length) return undefined;
  // A batch, or a document with several operations, is a mutation if any part is.
  const mutations = documents.flatMap((d) => [...d.matchAll(/(?<![\w$@.:]\s*)\bmutation\b\s*(\w*)/g)].map((m) => ({ name: m[1], fields: topFields(d, m.index! + m[0].length) })));
  if (mutations.length) {
    const called = mutations.flatMap((m) => m.fields).map(normalizeWords);
    // What a fragment asks for is not among the mutation's own fields.
    const fragments = documents.flatMap((d) => [...d.matchAll(/\bfragment\s+\w+\s+on\s+Mutation\b/g)].flatMap((m) => topFields(d, m.index! + m[0].length))).map(normalizeWords);
    return { type: "mutation", names: [...mutations.map((m) => normalizeWords(m.name)), ...called, ...fragments].filter(Boolean), fields: called };
  }
  // One part of a batch without its text could be anything.
  const parts = fields.map((f) => /^(\d+)\./.exec(f.key)?.[1]).filter((n) => n !== undefined);
  if (new Set(parts).size > documents.length) return undefined;
  return { type: "query", names: [], fields: [] };
}

/** The fields an operation asks for directly, by their real names: {a: placeOrder(id: 1) {id}} gives placeOrder. */
function topFields(document: string, from: number): string[] {
  const found: string[] = [];
  let round = 0;
  let depth = 0;
  for (const [token] of document.slice(from).matchAll(/\.\.\.\s*\w*|[@$]\w+|\w+\s*:(?=\s*\w)|\w+|[(){}]/g)) {
    if (token === "(") round++;
    else if (token === ")") round--;
    else if (round > 0) continue;
    else if (token === "{") depth++;
    else if (token === "}") { if (--depth <= 0) break; }
    else if (depth === 1 && !/^[@$]|:$/.test(token)) found.push(token.replace(/^\.\.\.\s*/, "fragment "));
  }
  return found;
}

// ── Putting it into words ─────────────────────────

/** Never shown, even to the user: the question also goes to logs and traces. */
const PRIVATE = /\b(pass(word|wd|code|phrase)?|pwd|secret|token|jwt|authorization|bearer|credentials?|session( ?id)?|signature|csrf|xsrf|authenticity|cvv|cvc|card ?number|cardnumber|cc ?number|iban|ssn|pin|otp|api ?key|account ?number|routing ?number)\b/;
/** Of these the last four are shown: they are how people check who gets paid, and from what. */
const ENDING_SHOWN = /\b(iban|account ?number|card ?number|cardnumber|cc ?number)\b/;
/** The fields worth showing first. */
const TELLING = /\b(item|items|product|name|title|sku|quantity|qty|total|amount|price|currency|to|recipient|email|address|plan|account|subject|message|text|date|id|action)\b/;
/** How much, and who gets it: whatever else a page sends along, the user sees these. */
const DECISIVE = /^((grand |order |sub ?)?total( (price|amount|cost))?|amount|sum|currency|to|recipients?|payee|beneficiary|account|iban|account ?number|visibility|role)$/;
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
  if (request.action) parts.push(`action: ${tidy(mask(request.action), 24)}`);
  const all = readFields(request);
  const fields = all.filter((f) => !EMPTY.test(f.value));
  // {"collaborators":[]} takes everybody off: when nothing else is sent, what is emptied is the message.
  if (!fields.length) fields.push(...all.map((f) => ({ ...f, value: "(emptied)" })));
  const emptied = fields.length < all.length ? all.length - fields.length : 0;
  const rank = (key: string) => {
    const own = normalizeWords(lastKey(key));
    // One line of a list says less than what is said about the whole.
    return (DECISIVE.test(own) ? 0 : TELLING.test(own) ? 2 : 4) + (/(^|\.)\d+\./.test(key) ? 1 : 0);
  };
  const ranked = fields.map((f, i) => ({ ...f, i, rank: rank(f.key) }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i);
  const telling = (f: Field) => rank(f.key) < 4 ? 0 : 1;
  for (const f of ranked.slice(0, SHOWN_FIELDS).sort((a, b) => telling(a) - telling(b) || a.i - b.i)) {
    parts.push(`${tidy(mask(label(f.key, fields)), 32)}: ${shown(f, mask)}`);
  }
  if (ranked.length > SHOWN_FIELDS) parts.push(`+${ranked.length - SHOWN_FIELDS} more fields`);
  if (emptied) parts.push(`${emptied} emptied`);
  if (request.unreadable) parts.push("with contents Orbit cannot read (a file, for example)");
  return parts.join(" · ");
}

/** An address for the record, without the tokens and passwords in its query. */
export const withoutPrivate = (url: string) => url.replace(/([?&#])([^=&#]+)=([^&#]*)/g, (all, sep, key) => PRIVATE.test(normalizeWords(decode(key))) ? `${sep}${key}=••••••` : all);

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
