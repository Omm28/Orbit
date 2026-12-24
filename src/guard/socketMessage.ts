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
/** The protocol's own words, and looking rather than doing: subscribing to the order book orders nothing. */
const TALK = /\b(subscribe|unsubscribe|sub|unsub|subscription|get|fetch|list|query|load|search|watch|listen|join|leave|track|view(ed)?|presence|typing|heartbeat|ping|pong|ack|updated|status)\b/;

const ENVELOPE = /^(payload|data|d|message|msg|event|body|params|args|arguments|request|command)$/i;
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
    const body = typeof value === "string" ? value : JSON.stringify(value);
    if (value === undefined) continue;
    // GraphQL is judged as it is over HTTP: every field of a mutation counts.
    const document = graphqlIn(value);
    if (document) {
      const verdict = classify({ method: "POST", url: "https://socket/graphql", body: JSON.stringify(document), contentType: "application/json" }, "load", rules);
      if (verdict.hold) return { kind: verdict.kind, body };
      continue;
    }
    const own = fieldsOf(value);
    if (names.some((name) => SUBSCRIBES.test(name))) continue;
    for (const name of names.map(normalizeWords)) {
      if (BARE.test(name) && !own.some((f) => ABOUT.test(f.key) && f.value !== "")) continue;
      const kind = name && !TALK.test(name) ? kindOf(name, rules) : undefined;
      if (kind) return { kind, body };
    }
    if (hasPaymentFields(readFields({ method: "POST", url, body }))) return { kind: "payment", body };
  }
  return undefined;
}

/** SignalR puts several messages in one, each ended by a record separator. */
const split = (message: string) => message.split("\u001e").filter((part) => part.trim());

function read(text: string): { value: unknown; names: string[] } {
  // STOMP: SEND, headers, an empty line, the body.
  const stomp = /^SEND\r?\n([^]*?)\r?\n\r?\n([^\0]*)/.exec(text);
  if (stomp) {
    const destination = /^destination:(.*)$/m.exec(stomp[1])?.[1] ?? "";
    const inner = read(stomp[2]);
    return { value: { destination, body: inner.value ?? stomp[2] }, names: [lastWords(destination), ...inner.names] };
  }
  // The same inside SockJS, as Spring sends it: ["SEND\ndestination:…"]
  const wrapped = /^\s*\["/.test(text) ? parse(text) : undefined;
  if (Array.isArray(wrapped) && wrapped.every((frame) => typeof frame === "string") && wrapped.some((frame) => frame.startsWith("SEND"))) {
    const frames = wrapped.map((frame) => read(frame));
    return { value: frames.map((f) => f.value), names: frames.flatMap((f) => f.names) };
  }
  // Socket.IO: 42["placeOrder",{…}], 42/shop,7["placeOrder",{…}]
  const socketIo = /^\d+(?:\/[^,[]*,)?\d*(?=\[)/.exec(text);
  // Others put a length or a command in front: ~m~54~m~{"m":"…"}
  const value = parse(text) ?? parse(text.slice(Math.max(0, text.search(/[[{]/))));
  if (value === undefined) return { value, names: [] };
  const names: string[] = [];
  // Socket.IO's event comes first; Phoenix's comes fourth, after two numbers and the topic.
  if (Array.isArray(value)) names.push(...[socketIo ? value[0] : undefined, value.length === 5 ? value[3] : undefined].filter((x): x is string => typeof x === "string"));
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
  if ((a === "p" || a === "m") && typeof b?.p === "string") names.push(b.d === null ? "delete" : b.p.split("/").filter((s) => s && !/\d/.test(s)).join(" "));
}

/** The message's own fields, and those of what it carries: {"type":"message","payload":{"to":"bob"}}. */
const fieldsOf = (value: unknown) => typeof value !== "object" || value === null ? [] : Object.entries(value).flatMap(([key, inner]) =>
  inner !== null && typeof inner === "object" && ENVELOPE.test(key) ? Object.entries(inner).map(([k, v]) => ({ key: k, value: v })) : [{ key, value: inner }]);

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
