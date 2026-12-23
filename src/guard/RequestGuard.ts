// ──────────────────────────────────────────────────
//  Orbit – Request guard
//  Pauses a request that would change something (an order, a payment, a
//  deletion, anything not known to be harmless) inside the browser, before
//  it is sent. It then waits for a yes or a no. What the user approves is
//  the paused request itself, so nothing can be swapped in between, and
//  nothing is ever sent twice.
//
//  It looks twice. handle() sees what a page sends while the page is there.
//  leaving() sees everything on its way out of the browser (lastDoor.ts) and
//  stops what never came past handle(). Each request that handle() lets go
//  gets a ticket for the last door, good once.
//
//  It cannot see WebSocket messages, or know that a GET changes something
//  on the server.
// ──────────────────────────────────────────────────

import { createHash } from "crypto";
import { Browser, Page, Request, Route } from "playwright";
import { logger } from "../utils/logger";
import { EffectKind, EffectRules, OutgoingRequest, Phase, classify, describeRequest, effectPhrase, hostOf, signature } from "./effects";
import { Leaving, overriddenMethod, watchLastDoor } from "./lastDoor";

export interface HeldRequest {
  readonly url:     string;
  readonly method:  string;
  readonly kind:    EffectKind;
  /** "This sends an order to shop.com: POST /api/orders · item: Aero 13" */
  readonly reason:  string;
  /** It would replace the page itself. Chromium answers nothing about a page while this waits. */
  readonly navigation: boolean;
  /** The question for the user. */
  readonly question: string;
  /** Sends it. False when the page had already given up on it, so nothing was sent. */
  send(): Promise<boolean>;
  /** Drops it: the page sees a failed request, or simply stays where it is. */
  refuse(): Promise<void>;
}

/** One line of the record of what left the browser, or was stopped. */
export interface SentRequest {
  method:   string;
  /** Host, address and fields, with secrets masked. */
  summary:  string;
  decision: "passed" | "approved" | "refused" | "abandoned";
  why:      string;
  status?:  number;
}

/** The two things that can be done with a paused request, and how. */
interface Exit { proceed(entry: SentRequest): Promise<boolean>; drop(): Promise<void> }
interface Waiting extends HeldRequest { key: string; body?: string; exit: Exit }
interface Ticket { body?: string; until: number }

const MAX_RECORDED = 200;
/** How long to wait for the answer to an approved request before looking at the page. */
const RESPONSE_WAIT_MS = 10_000;
/** From one check to the next takes milliseconds; a ticket nobody used must not wait for another request. */
const TICKET_MS = 5_000;

export class RequestGuard {
  /** Every request that could change something, in order. */
  readonly sent: SentRequest[] = [];
  private queue: Waiting[] = [];
  private tickets = new Map<string, Ticket[]>();
  /** What pages sent by themselves while loading; the same again later is not the user's doing. */
  private housekeeping = new Set<string>();
  private phase: Phase = "load";
  /** Pages that have loaded something new since the last input. */
  private loadedSince = new WeakSet<Page>();
  private closed = false;
  private watching = false;
  private navigationWaiters: (() => void)[] = [];
  /** Called as soon as a request is held, for callers that ask straight away. */
  onHeld?: (held: HeldRequest) => void;

  constructor(private readonly rules: EffectRules = {}, private readonly mask: (text: string) => string = (t) => t) {
    for (const source of rules.allowRequests ?? []) {
      try { new RegExp(source, "i"); } catch { throw new Error(`Safety policy: allowRequests has "${source}", which is not a valid regular expression.`); }
    }
  }

  /** Guards the last door of the browser. Once per browser; without it only what pages send is seen. */
  async watch(browser: Browser, mayRedirectTo?: (url: string) => boolean): Promise<void> {
    this.watching = true;
    await watchLastDoor(browser, { decide: (leaving) => this.leaving(leaving), mayRedirectTo });
  }

  /** Says what is about to happen in the browser; decides how an unknown request is judged. */
  enter(phase: Phase): void {
    this.phase = phase;
    this.loadedSince = new WeakSet();
  }

  /** The oldest request still waiting for an answer. */
  get next(): HeldRequest | undefined { return this.queue[0]; }

  /** Resolves when a request that would replace a page is held; until it is answered, that page cannot be read. */
  navigationHeld(): Promise<void> {
    if (this.queue.some((h) => h.navigation)) return Promise.resolve();
    return new Promise((resolve) => this.navigationWaiters.push(resolve));
  }

  /** Refuses everything that is waiting now. */
  async refuseAll(): Promise<void> {
    for (const held of [...this.queue]) await held.refuse();
  }

  /** Refuses everything still waiting, now and from here on. Call before closing the browser. */
  async close(): Promise<void> {
    this.closed = true;
    await this.refuseAll();
  }

  // ── First look: a page sends something ──────────

  /** Returns once the request has been passed on or paused. */
  async handle(route: Route, request: Request): Promise<void> {
    const outgoing = read(request);
    const page = pageOf(request);
    const navigation = request.isNavigationRequest() && isTopFrame(request);
    const safe = isSafe(outgoing);
    // A form that posts itself into the page's place is never just a page loading.
    const loading = !navigation && (this.phase === "load" || (!!page && this.loadedSince.has(page)));
    const verdict = classify(outgoing, loading || safe ? "load" : "input", this.rules);
    // A click that opens another page: from here on, its requests are that page loading.
    if (navigation && !verdict.hold && page) this.loadedSince.add(page);

    const mark = safe ? "" : signature(outgoing);
    if (!verdict.hold && loading && !safe && this.housekeeping.size < 1000) this.housekeeping.add(mark);
    const known = verdict.hold && verdict.kind === "change" && !navigation && this.housekeeping.has(mark);
    if (!verdict.hold || known) {
      if (!safe) {
        this.track(request, this.record(outgoing, "passed", verdict.hold ? "the page was already sending this by itself" : verdict.why));
        this.ticket(outgoing);
      }
      return route.fallback();
    }
    this.hold(outgoing, verdict.kind, verdict.why, navigation, this.pageExit(route, request, outgoing, navigation));
  }

  /** Holds a page load that the policy blocks, instead of a plain question about its address: it carries a form. */
  holdNavigation(route: Route, request: Request, why: string): void {
    const outgoing = read(request);
    const verdict = classify(outgoing, "input", { ...this.rules, mode: "ask", allowRequests: [] });
    this.hold(outgoing, verdict.hold ? verdict.kind : "change", why, true, this.pageExit(route, request, outgoing, true), `${why.replace(/\.?$/, ".")} `);
  }

  private pageExit(route: Route, request: Request, outgoing: OutgoingRequest, navigation: boolean): Exit {
    return {
      proceed: async (entry) => {
        if (request.failure()) return false;
        this.ticket(outgoing);
        try { await route.fallback(); } catch { return false; }
        await this.track(request, entry);
        return true;
      },
      // "204 No Content" leaves the page and its form as they are; an abort would show an error page.
      drop: () => (navigation ? route.fulfill({ status: 204 }) : route.abort("blockedbyclient")).catch(() => undefined),
    };
  }

  // ── Second look: something leaves the browser ───

  private leaving({ outgoing, navigation, proceed, drop }: Leaving): void {
    if (this.useTicket(outgoing)) return void proceed();
    const exit: Exit = { proceed, drop };

    // Its page is gone, but the user is still being asked about it: their answer now counts here.
    const asked = this.queue.find((held) => held.key === keyOf(outgoing) && same(held.body, bodyOf(outgoing)));
    if (asked) { asked.exit = exit; return; }

    const loading = !navigation && this.phase === "load";
    const verdict = classify(outgoing, loading ? "load" : "input", this.rules);
    if (!verdict.hold || (verdict.kind === "change" && !navigation && this.housekeeping.has(signature(outgoing)))) {
      this.record(outgoing, "passed", verdict.hold ? "the page was already sending this by itself" : verdict.why);
      return void proceed();
    }
    this.hold(outgoing, verdict.kind, verdict.why, navigation, exit);
  }

  private ticket(outgoing: OutgoingRequest): void {
    if (!this.watching) return;
    const key = keyOf(outgoing);
    const now = Date.now();
    this.tickets.set(key, [...(this.tickets.get(key) ?? []).filter((t) => t.until > now), { body: bodyOf(outgoing), until: now + TICKET_MS }]);
  }

  private useTicket(outgoing: OutgoingRequest): boolean {
    const key = keyOf(outgoing);
    const tickets = (this.tickets.get(key) ?? []).filter((t) => t.until > Date.now());
    const i = tickets.findIndex((t) => same(t.body, bodyOf(outgoing)));
    if (i >= 0) tickets.splice(i, 1);
    if (tickets.length) this.tickets.set(key, tickets); else this.tickets.delete(key);
    return i >= 0;
  }

  // ── Holding ─────────────────────────────────────

  private hold(outgoing: OutgoingRequest, kind: EffectKind, why: string, navigation: boolean, exit: Exit, before = ""): void {
    if (this.closed) {
      this.record(outgoing, "refused", "the run had ended");
      void exit.drop();
      return;
    }
    const summary = describeRequest(outgoing, this.mask);
    const reason = `${before}This ${effectPhrase(kind, outgoing.url)}: ${summary}`;
    logger.info(`[RequestGuard] Holding ${summary}: ${why.replace(/\.$/, "")}.`);

    let settled = false;
    const settle = () => {
      if (settled) return false;
      settled = true;
      this.queue = this.queue.filter((h) => h !== held);
      return true;
    };
    const held: Waiting = {
      url: outgoing.url, method: methodOf(outgoing), kind, navigation, reason, question: `${reason}. Send it?`,
      key: keyOf(outgoing), body: bodyOf(outgoing), exit,
      send: async () => {
        if (!settle()) return false;
        const entry = this.record(outgoing, "approved", "the user said yes");
        if (await held.exit.proceed(entry)) return true;
        entry.decision = "abandoned";
        entry.why = "the page gave up waiting";
        return false;
      },
      refuse: async () => {
        if (!settle()) return;
        this.record(outgoing, "refused", why);
        await held.exit.drop();
      },
    };
    this.queue.push(held);
    if (navigation) for (const resolve of this.navigationWaiters.splice(0)) resolve();
    this.onHeld?.(held);
  }

  private record(request: OutgoingRequest, decision: SentRequest["decision"], why: string): SentRequest {
    const entry: SentRequest = { method: methodOf(request), summary: `${hostOf(request.url)} · ${describeRequest(request, this.mask)}`, decision, why };
    if (this.sent.length < MAX_RECORDED) this.sent.push(entry);
    return entry;
  }

  /** Notes the answer's status once it is there. */
  private async track(request: Request, entry: SentRequest): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const response = await Promise.race([
      request.response().catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), RESPONSE_WAIT_MS); timer.unref(); }),
    ]);
    clearTimeout(timer);
    if (response) entry.status = response.status();
  }
}

const methodOf = (request: OutgoingRequest) => (request.override ?? request.method).toUpperCase();
const isSafe = (request: OutgoingRequest) => /^(GET|HEAD|OPTIONS)$/.test(methodOf(request)) && /^(GET|HEAD|OPTIONS)$/i.test(request.method);
const keyOf = (request: OutgoingRequest) => `${request.method.toUpperCase()} ${request.url.split("#")[0]}`;
/** A fingerprint of the body, or undefined when the body could not be read whole. */
const bodyOf = (request: OutgoingRequest) => request.unreadable ? undefined : createHash("sha256").update(request.body ?? "").digest("hex");
const same = (a: string | undefined, b: string | undefined) => a === undefined || b === undefined || a === b;

function read(request: Request): OutgoingRequest {
  let body: string | null = null;
  let unreadable = false;
  const headers = request.headers();
  try {
    body = request.postDataBuffer()?.toString("utf8") ?? null;
    unreadable = !body && (Number(headers["content-length"] ?? 0) > 0 || /multipart/.test(headers["content-type"] ?? ""));
  } catch {
    unreadable = true;
  }
  return { method: request.method(), url: request.url(), body, contentType: headers["content-type"], unreadable, override: overriddenMethod(headers), beacon: request.resourceType() === "ping" };
}

function isTopFrame(request: Request): boolean {
  try { return request.frame().parentFrame() === null; } catch { return false; }
}

function pageOf(request: Request): Page | undefined {
  try { return request.frame().page(); } catch { return undefined; }
}
