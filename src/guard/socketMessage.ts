// ──────────────────────────────────────────────────
//  Orbit – What a WebSocket message does
//  A socket has no address or method per message, and a busy page sends
//  one every second. So only a message that names an order, a payment, a
//  deletion or the like is held; the rest passes, and the record says that
//  the page has a socket.
//
//  Read here: plain JSON, Socket.IO, SignalR, Phoenix and LiveView, Rails
//  Action Cable, Meteor, GraphQL over WebSocket, Firebase, STOMP.
// ──────────────────────────────────────────────────

import { normalizeWords } from "../agent/Guardrails";
import { EffectKind, EffectRules, classify, hasPaymentFields, kindOf, readFields } from "./effects";

/** Keys whose value says what the message is for. */
const NAMES = /^(_?action|type|event|event_?name|name|op|operation(name)?|method|cmd|command|target|msg|m|intent|mutation|udfpath|destination)$/i;
/** Looking, or the protocol's own talk: subscribing to the order book orders nothing. */
const LOOKS = /^(subscribe|unsubscribe|sub|unsub|get|fetch|list|query|load|search|watch|listen|join|leave|track|view|on)\b|^(authori[sz]e|(set|sort) order)$/;
/** News and signs of life: "order placed", "messages read", "send cursor". Unless the name begins with a deed. */
const TELLS = /(^| )(\w+ed|read|seen|draft|presence|typing|heartbeat|ping|pong|ack|status|snapshot|cursor|move|(un)?subscribe)$/;
const DEED = /^(place|submit|create|confirm|buy|pay|purchase|delete|remove|cancel|publish|approve)\b/;
/** Taking away what one types, draws or listens to happens on every keystroke. */
const EDITS = /^(remove|delete|cancel) (text|chars?|shapes?|nodes?|entity|entities|elements?|filters?|listeners?|handlers?|uploads?|selections?|cursors?|marks?|peers?|players?|tracks?|highlights?|typing)$/;

const harmless = (name: string) => (LOOKS.test(name) && !/ and /.test(name)) || EDITS.test(name) || (TELLS.test(name) && !DEED.test(name));

const ENVELOPE = /^(payload|data|d|messages?|msg|event|body|params|args|arguments|request|command)$/i;
/** Asks for news about what the rest of the message names. */
const SUBSCRIBES = /^(sub|unsub|subscribe|unsubscribe)$/i;

/** One word that is often the protocol's own: it counts only together with whom or what it is for. */
const BARE = /^(messages?|send|post|share|cancel|broadcast|publish|invite|reply|comments?)$/;
const ABOUT = /^(id|to|text|recipients?|content|body|(order|booking|subscription|message|post|item|user|chat|conversation|channel)_?id)$/i;

/** What a message does, or undefined when nothing says that it changes anything that matters. */
export function socketEffect(message: string, url: string, rules: EffectRules = {}): { kind: EffectKind; body: string } | undefined {
  if (rules.mode === "off") return undefined;
  if ((rules.allowRequests ?? []).some((source) => new RegExp(source, "i").test(`WEBSOCKET ${url}`))) return undefined;
  for (const part of split(message)) {
    const { value, names } = read(part);
    if (value === undefined || value === null) continue;
    const body = asJson(value);
    // GraphQL is judged as it is over HTTP: every field of a mutation counts.
    const document = graphqlIn(value);
    if (document) {
      const verdict = classify({ method: "POST", url: "https://socket/graphql", body: asJson(document), contentType: "application/json" }, "load", rules);
      if (verdict.hold) return { kind: verdict.kind, body };
      continue;
    }
    const own = fieldsOf(value);
    // A stored GraphQL operation is also sent as "subscribe", with only its name.
    const stored = typeof (value as { payload?: { operationName?: unknown } }).payload?.operationName === "string";
    if (names.some((name) => SUBSCRIBES.test(name)) && !stored) continue;
    for (const name of names.map((n) => normalizeWords(n).replace(/\border ?book\b/g, "prices").trim())) {
      if (BARE.test(name) && !own.some((f) => ABOUT.test(f.key) && f.value !== "")) continue;
      const kind = !name || harmless(name) ? undefined : /^(cancel|delete|remove)\b/.test(name) ? "deletion" : kindOf(name, rules);
      if (kind) return { kind, body };
    }
    if (hasPaymentFields(readFields({ method: "POST", url, body }))) return { kind: "payment", body };
  }
  return undefined;
}

/** The parts of a message, each judged on its own: SignalR's end with a record separator, SockJS and batches are lists. */
const split = (message: string): string[] => message.split("\u001e").flatMap((part) => {
  const list = /^\s*\[/.test(part) ? parse(part) : undefined;
  if (Array.isArray(list) && list.length && list.every((x) => typeof x === "string") && /^\s*(\{|\[|SEND\b)/.test(list[0])) return list.flatMap(split);
  if (Array.isArray(list) && list.length > 1 && list.every((x) => x !== null && typeof x === "object" && !Array.isArray(x))) return list.map(asJson);
  return [part];
}).filter((part) => part.trim());

/** Throws for what is nested thousands deep; the caller then does not send it. */
const asJson = (value: unknown): string => typeof value === "string" ? value : JSON.stringify(value) ?? "";

function read(text: string): { value: unknown; names: string[] } {
  // STOMP: SEND, headers, an empty line, the body.
  const stomp = /^SEND\r?\n([^]*?)\r?\n\r?\n([^\0]*)/.exec(text);
  if (stomp) {
    const destination = /^destination:(.*)$/m.exec(stomp[1])?.[1] ?? "";
    const inner = read(stomp[2]);
    return { value: { destination, body: inner.value ?? stomp[2] }, names: [lastWords(destination), ...inner.names] };
  }
  // Socket.IO: 42["placeOrder",{…}], 42/shop,7["placeOrder",{…}]
  const socketIo = /^\d+-?(?:\/[^,[]*,)?\d*(?=\[)/.exec(text);
  // Others put a length or a command in front: ~m~54~m~{"m":"…"}
  const value = parse(text) ?? parse(text.slice(Math.max(0, text.search(/[[{]/))));
  if (value === undefined) return { value, names: [] };
  const names: string[] = [];
  // Socket.IO's event comes first; Phoenix's comes fourth, after two numbers and the topic.
  if (Array.isArray(value)) names.push(...[socketIo ? value[0] : undefined, value.length === 5 ? value[3] : undefined].filter((x): x is string => typeof x === "string"));
  // Feathers: "create", "orders". Sails: "post", {"url":"/orders"}.
  if (socketIo && Array.isArray(value) && /^(create|update|patch|remove|post|put|delete)$/.test(String(value[0]))) {
    const target = typeof value[1] === "string" ? value[1] : (value[1] as { url?: unknown } | null)?.url;
    if (typeof target === "string") names.push(`${value[0]} ${lastWords(target)}`);
  }
  // {"placeOrder":{…}}
  const keys = Object.keys(value ?? {});
  if (!Array.isArray(value) && keys.length === 1 && typeof (value as Record<string, unknown>)[keys[0]] === "object") names.push(keys[0]);
  collect(value, names);
  return { value, names };
}

/** `enveloped`: this is the message itself, not a thing it is about: {"product":{"name":"Order pad"}} names no operation. */
function collect(value: unknown, names: string[], enveloped = true, depth = 0): void {
  if (value === null || typeof value !== "object" || depth > 5) return;
  const entries = Object.entries(value);
  for (const [key, inner] of entries) {
    const inside = enveloped && (Array.isArray(value) || ENVELOPE.test(key));
    if (typeof inner !== "string") collect(inner, names, inside, depth + 1);
    // Action Cable sends JSON inside JSON.
    else if (/^\s*[[{]/.test(inner)) collect(parse(inner), names, inside, depth + 1);
    else if (!Array.isArray(value) && NAMES.test(key) && (enveloped || /action|event|method/i.test(key)) && inner.length < 100) names.push(lastWords(inner));
  }
  // tRPC: {"method":"mutation","params":{"path":"order.create"}}
  const { method, params } = value as { method?: unknown; params?: { path?: unknown } };
  if (method === "mutation" && typeof params?.path === "string") names.push(lastWords(params.path));
  // Firebase: {"t":"d","d":{"a":"p","b":{"p":"/orders/7","d":{…}}}} writes to a path; "d": null there deletes it.
  const { a, b } = value as { a?: unknown; b?: { p?: unknown; d?: unknown } };
  // An update of several paths at once names them as keys.
  if (a === "m" && b?.d && typeof b.d === "object") for (const [path, to] of Object.entries(b.d)) names.push(to === null ? "delete" : words(path));
  if ((a === "p" || a === "m") && typeof b?.p === "string") names.push(b.d === null ? "delete" : words(b.p));
}

/** The message's own fields, and those of what it carries: {"type":"message","payload":{"to":"bob"}}. */
const fieldsOf = (value: unknown) => typeof value !== "object" || value === null ? [] : Object.entries(value).flatMap(([key, inner]) =>
  inner !== null && typeof inner === "object" && ENVELOPE.test(key) ? Object.entries(inner).map(([k, v]) => ({ key: k, value: v })) : [{ key, value: inner }]);

/** A path without its ids. */
const words = (path: string) => path.split("/").filter((s) => s && !/\d/.test(s)).join(" ");

/** "/app/orders" and "orders:place" as words. */
const lastWords = (text: string) => text.replace(/[/:.]+/g, " ").trim();

function graphqlIn(value: unknown, depth = 0): { query: string } | undefined {
  if (value === null || typeof value !== "object" || depth > 3) return undefined;
  const { query } = value as { query?: unknown };
  if (typeof query === "string" && /^\s*(\{|(query|mutation|subscription|fragment)\b|#)/.test(query)) return { query };
  for (const inner of Object.values(value)) { const found = graphqlIn(inner, depth + 1); if (found) return found; }
  return undefined;
}

function parse(text: string): unknown {
  try { const value = JSON.parse(text); return value !== null && typeof value === "object" ? value : undefined; } catch { return undefined; }
}
