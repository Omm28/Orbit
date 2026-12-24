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
//  socket() stands between a page and its WebSocket. What the guard cannot
//  know is that a GET changes something on the server.
// ──────────────────────────────────────────────────

import { createHash } from "crypto";
import { Browser, Dialog, Page, Request, Route, WebSocketRoute } from "playwright";
import { logger } from "../utils/logger";
import { within } from "../utils/limit";
import { socketEffect } from "./socketMessage";
import { EffectKind, EffectRules, OutgoingRequest, Phase, classify, describeRequest, dialogEffect, quote, effectPhrase, hostOf, signature } from "./effects";
import { Leaving, isForeign, namedAction, overriddenMethod, watchLastDoor } from "./lastDoor";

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
  /** The address without its query, with secrets masked. */
  url:      string;
  /** What it looked like, for one that was asked about. */
  kind?:    EffectKind;
  /** Host, address and fields, with secrets masked. */
  summary:  string;
  decision: "passed" | "approved" | "refused" | "abandoned";
  why:      string;
  status?:  number;
}

/** The two things that can be done with a paused request, and how. */
interface Exit { proceed(entry: SentRequest): Promise<boolean>; drop(): Promise<void> }
interface Waiting extends Omit<HeldRequest, "navigation"> { navigation: boolean; key: string; body?: string; exit: Exit }
interface Ticket { body?: string; approved: boolean }

/** Some sites send plain text as binary. Undefined for what really is binary. */
const asText = (bytes: Buffer): string | undefined => { try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return undefined; } };

const MAX_RECORDED = 200;
/** How long to wait for the answer to an approved request before looking at the page. */
const RESPONSE_WAIT_MS = 10_000;
/** A page that waits this long, and then does not answer for as long again, is frozen by what is held. */
const FREEZE_CHECK_MS = 1_000;

export class RequestGuard {
  /** Every request that could change something, in order. */
  readonly sent: SentRequest[] = [];
  private queue: Waiting[] = [];
  private tickets = new Map<string, Ticket[]>();
  /** What pages sent by themselves while loading; the same again later is not the user's doing. */
  private housekeeping = new Set<string>();
  /** Unrecognised changes the user said yes to since the last input: a page that repeats one word for word is not asked about again. */
  private approvedChanges = new Set<string>();
  private phase: Phase = "load";
  /** Pages that have loaded something new since the last input. */
  private loadedSince = new WeakSet<Page>();
  /** The last page load each tab asked for. It counts once it has replaced the page, which a download never does. */
  private opening = new WeakMap<Page, Request>();
  private listening = new WeakSet<Page>();
  private closed = false;
  /** Sockets that go through socket() and are about to be opened. */
  private checkedSockets: string[] = [];
  private watching = false;
  /** One promise for everybody who waits for the next held page load. */
  private navigationWait?: { promise: Promise<void>; resolve: () => void };
  /** Called as soon as a request is held, for callers that ask straight away. */
  onHeld?: (held: HeldRequest) => void;

  constructor(private readonly rules: EffectRules = {}, private readonly mask: (text: string) => string = (t) => t) {
    for (const source of rules.allowRequests ?? []) {
      try { new RegExp(source, "i"); } catch { throw new Error(`Safety policy: allowRequests has "${source}", which is not a valid regular expression.`); }
    }
  }

  /** Guards the last door of the browser. Once per browser; without it only what pages send is seen. */
  async watch(browser: Browser, mayRedirectTo?: (url: string, afterYes: boolean) => boolean): Promise<void> {
    this.watching = true;
    await watchLastDoor(browser, { decide: (leaving) => this.leaving(leaving), mayRedirectTo });
  }

  /** Says what is about to happen in the browser; decides how an unknown request is judged. */
  enter(phase: Phase): void {
    this.phase = phase;
    this.loadedSince = new WeakSet();
    this.approvedChanges.clear();
  }

  /** The oldest request still waiting for an answer. */
  get next(): HeldRequest | undefined { return this.queue[0]; }

  /** Resolves when a request that would replace a page is held; until it is answered, that page cannot be read. */
  navigationHeld(): Promise<void> {
    if (this.queue.some((h) => h.navigation)) return Promise.resolve();
    if (!this.navigationWait) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      this.navigationWait = { promise, resolve };
    }
    return this.navigationWait.promise;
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
    if (navigation && !verdict.hold && page) this.opens(page, request);

    const mark = safe ? "" : signature(outgoing);
    if (!verdict.hold && loading && !safe && comparable(outgoing) && this.housekeeping.size < 1000) this.housekeeping.add(mark);
    const known = verdict.hold && !navigation ? this.excuse(outgoing, verdict.kind, mark) : undefined;
    if (!verdict.hold || known) {
      if (!safe) {
        this.ticket(outgoing, request);
        void this.track(request, this.record(outgoing, "passed", known ?? verdict.why));
      }
      return route.fallback();
    }
    this.hold(outgoing, verdict.kind, verdict.why, navigation, this.pageExit(route, request, outgoing, navigation));
    const held = this.queue[this.queue.length - 1];
    if (held && page && !navigation) setTimeout(() => void this.checkFrozen(held, page), FREEZE_CHECK_MS).unref();
  }

  /** Why an unrecognised change needs no question of its own, if it does not. */
  private excuse(outgoing: OutgoingRequest, kind: EffectKind, mark = signature(outgoing)): string | undefined {
    if (kind !== "change") return undefined;
    if (!comparable(outgoing)) return undefined;
    if (this.housekeeping.has(mark)) return "the page was already sending this by itself";
    if (this.approvedChanges.has(`${keyOf(outgoing)} ${bodyOf(outgoing)}`)) return "the user just said yes to the same request";
    return undefined;
  }

  /** From the moment the tab shows what it asked for, its requests are that page loading. */
  private opens(page: Page, request: Request): void {
    if (!this.listening.has(page)) {
      this.listening.add(page);
      page.on("framenavigated", (frame) => {
        let last = this.opening.get(page);
        for (let next = last?.redirectedTo(); next; next = next.redirectedTo()) last = next;
        // A page that only changes its own address fires this too.
        if (frame === page.mainFrame() && last && withoutHash(last.url()) === withoutHash(frame.url())) {
          this.loadedSince.add(page);
          // Once: a later change of only the #hash loads nothing.
          this.opening.delete(page);
        }
      });
    }
    this.opening.set(page, request);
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
        this.ticket(outgoing, request, true);
        const page = navigation ? pageOf(request) : undefined;
        if (page) this.opens(page, request);
        try { await route.fallback(); } catch { return false; }
        await this.track(request, entry);
        return true;
      },
      // "204 No Content" leaves the page and its form as they are; an abort would show an error page.
      drop: () => (navigation ? route.fulfill({ status: 204 }) : route.abort("blockedbyclient")).catch(() => undefined),
    };
  }

  // ── The page asks something itself ──────────────

  /**
   * confirm("Delete it?") is a question for the user, not for the model. The
   * page stands still until it is answered, as with a held page load.
   */
  dialog(dialog: Dialog): void {
    const answer = (yes: boolean) => (yes ? dialog.accept() : dialog.dismiss()).then(() => true, () => false);
    if (dialog.type() === "alert" || dialog.type() === "beforeunload") return void answer(true);
    if (dialog.type() === "prompt" || this.closed) return void answer(false);
    const kind = dialogEffect(dialog.message(), this.rules);
    if (!kind) return void answer(true);
    const url = dialog.page()?.url() ?? "";
    const reason = `The page asks: ${quote(dialog.message(), this.mask)}`;
    logger.info(`[RequestGuard] ${reason}`);
    const held: Waiting = {
      url, method: "CONFIRM", kind, navigation: true, reason, question: `${reason}. Answer OK?`, key: "",
      exit: { proceed: () => answer(true), drop: async () => { await answer(false); } },
      send: async () => this.leave(held) && held.exit.proceed({ method: "", url, summary: "", decision: "approved", why: "" }),
      refuse: async () => { if (this.leave(held)) await held.exit.drop(); },
    };
    this.enqueue(held);
  }

  // ── WebSockets ──────────────────────────────────

  /** Stands between a page and its socket. Messages keep flowing while one of them waits for an answer. */
  socket(ws: WebSocketRoute): void {
    const url = ws.url();
    this.checkedSockets.push(new URL(url).href);
    const server = ws.connectToServer();
    let open = true;
    let noted = false;
    ws.onClose((code, reason) => { open = false; void server.close({ code, reason }).catch(() => undefined); });
    server.onClose((code, reason) => { open = false; void ws.close({ code, reason }).catch(() => undefined); });
    ws.onMessage((message) => {
      const text = typeof message === "string" ? message : asText(message);
      let effect: ReturnType<typeof socketEffect>;
      try {
        effect = text === undefined ? undefined : socketEffect(text, url, this.rules);
      } catch (err) {
        // Nested thousands deep, say. What cannot be read is not sent, and must not end the process.
        logger.warn(`[RequestGuard] Stopped a WebSocket message that could not be checked: ${err instanceof Error ? err.message : err}`);
        this.record({ method: "WEBSOCKET", url, body: null }, "refused", "a message could not be checked");
        return;
      }
      if (effect) {
        const outgoing: OutgoingRequest = { method: "WEBSOCKET", url, body: effect.body, contentType: "application/json" };
        this.hold(outgoing, effect.kind, "of the operation it names", false, {
          proceed: async () => { if (open) server.send(message); return open; },
          drop: async () => undefined,
        });
        return;
      }
      if (!noted && this.rules.mode !== "off") {
        noted = true;
        this.record({ method: "WEBSOCKET", url, body: null }, "passed", "an open connection: only a message that names an order, payment, deletion or the like is held");
      }
      server.send(message);
    });
  }

  /** Every socket a page opens, also those a Web Worker of its opens, which cannot be stood in front of. */
  opened(url: string): void {
    const checked = this.checkedSockets.indexOf(new URL(url).href);
    if (checked >= 0) return void this.checkedSockets.splice(checked, 1);
    if (this.rules.mode === "off") return;
    logger.info(`[RequestGuard] A Web Worker opened ${this.mask(url)}: its messages cannot be checked.`);
    this.record({ method: "WEBSOCKET", url, body: null }, "passed", "an open connection inside a Web Worker: its messages cannot be checked");
  }

  // ── Second look: something leaves the browser ───

  private leaving({ outgoing, navigation, approved, proceed, drop }: Leaving): void {
    const ticket = this.useTicket(outgoing);
    if (ticket?.approved) approved();
    if (ticket) return void proceed();
    const exit: Exit = { proceed: () => { approved(); return proceed(); }, drop };

    // Its page is gone, but the user is still being asked about it: their answer now counts here.
    const asked = this.queue.find((held) => held.key === keyOf(outgoing) && same(held.body, bodyOf(outgoing)));
    if (asked) { asked.exit = exit; return; }

    const loading = !navigation && this.phase === "load";
    const verdict = classify(outgoing, loading ? "load" : "input", this.rules);
    const known = verdict.hold && !navigation ? this.excuse(outgoing, verdict.kind) : undefined;
    if (!verdict.hold || known) {
      this.record(outgoing, "passed", known ?? verdict.why);
      return void proceed();
    }
    this.hold(outgoing, verdict.kind, verdict.why, navigation, exit);
  }

  /** Good for one pass, and only as long as the request itself is on its way: one nobody used must not wait for another. */
  private ticket(outgoing: OutgoingRequest, request: Request, approved = false): void {
    if (!this.watching) return;
    const key = keyOf(outgoing);
    const ticket: Ticket = { body: bodyOf(outgoing), approved };
    this.tickets.set(key, [...(this.tickets.get(key) ?? []), ticket]);
    const over = () => this.tear(key, ticket);
    request.response().then(over, over);
  }

  private useTicket(outgoing: OutgoingRequest): Ticket | undefined {
    const key = keyOf(outgoing);
    const ticket = this.tickets.get(key)?.find((t) => same(t.body, bodyOf(outgoing)));
    if (ticket) this.tear(key, ticket);
    return ticket;
  }

  private tear(key: string, ticket: Ticket): void {
    const left = (this.tickets.get(key) ?? []).filter((t) => t !== ticket);
    if (left.length) this.tickets.set(key, left); else this.tickets.delete(key);
  }

  // ── Holding ─────────────────────────────────────

  private hold(outgoing: OutgoingRequest, kind: EffectKind, why: string, navigation: boolean, exit: Exit, before = ""): void {
    if (this.closed) {
      this.record(outgoing, "refused", "the run had ended", kind);
      void exit.drop();
      return;
    }
    const summary = describeRequest(outgoing, this.mask);
    const reason = `${before}This ${effectPhrase(kind, outgoing.url)}: ${summary}`;
    logger.info(`[RequestGuard] Holding ${summary}: ${why.replace(/\.$/, "")}.`);

    const held: Waiting = {
      url: outgoing.url, method: methodOf(outgoing), kind, navigation, reason, question: `${reason}. Send it?`,
      key: keyOf(outgoing), body: bodyOf(outgoing), exit,
      send: async () => {
        if (!this.leave(held)) return false;
        const entry = this.record(outgoing, "approved", "the user said yes", kind);
        if (kind === "change" && comparable(outgoing)) this.approvedChanges.add(`${keyOf(outgoing)} ${bodyOf(outgoing)}`);
        if (await held.exit.proceed(entry)) return true;
        entry.decision = "abandoned";
        entry.why = "the page gave up waiting";
        return false;
      },
      refuse: async () => {
        if (!this.leave(held)) return;
        this.record(outgoing, "refused", why, kind);
        await held.exit.drop();
      },
    };
    this.enqueue(held);
  }

  private enqueue(held: Waiting): void {
    this.queue.push(held);
    if (held.navigation) { this.navigationWait?.resolve(); this.navigationWait = undefined; }
    this.onHeld?.(held);
  }

  /** A synchronous request stops its page dead until it is answered: then the page can no more be read than during a held page load. */
  private async checkFrozen(held: Waiting, page: Page): Promise<void> {
    if (!this.queue.includes(held)) return;
    const answers = await within(page.evaluate("true"), FREEZE_CHECK_MS, "").then(() => true, () => false);
    if (answers || !this.queue.includes(held)) return;
    held.navigation = true;
    this.navigationWait?.resolve();
    this.navigationWait = undefined;
  }

  /** Takes it out of the queue. False when it was answered before. */
  private leave(held: Waiting): boolean {
    if (!this.queue.includes(held)) return false;
    this.queue = this.queue.filter((h) => h !== held);
    return true;
  }

  private record(request: OutgoingRequest, decision: SentRequest["decision"], why: string, kind?: EffectKind): SentRequest {
    const entry: SentRequest = { method: methodOf(request), url: this.mask(request.url.split(/[?#]/)[0]), kind, summary: `${hostOf(request.url)} · ${describeRequest(request, this.mask)}`, decision, why };
    if (this.sent.length >= MAX_RECORDED) {
      // What the user decided stays on the record; the oldest usage data makes room.
      const oldest = this.sent.findIndex((e) => e.decision === "passed");
      if (oldest >= 0) this.sent.splice(oldest, 1);
    }
    this.sent.push(entry);
    return entry;
  }

  /** Notes the answer's status once it is there. */
  private async track(request: Request, entry: SentRequest): Promise<void> {
    const { why } = entry;
    // Until an answer is there, that is all we know: the run may be stopped, or the server gone.
    if (entry.decision === "approved") entry.why = `${why}, but no answer was seen: it may not have arrived`;
    let timer: NodeJS.Timeout | undefined;
    const response = await Promise.race([
      request.response().catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), RESPONSE_WAIT_MS); timer.unref(); }),
    ]);
    clearTimeout(timer);
    if (response) Object.assign(entry, { status: response.status(), why });
  }
}

const methodOf = (request: OutgoingRequest) => (request.override ?? request.method).toUpperCase();
const isSafe = (request: OutgoingRequest) => /^(GET|HEAD|OPTIONS)$/.test(methodOf(request)) && /^(GET|HEAD|OPTIONS)$/i.test(request.method);
const withoutHash = (url: string) => url.split("#")[0];
const keyOf = (request: OutgoingRequest) => `${request.method.toUpperCase()} ${withoutHash(request.url)}`;
/** A fingerprint of the body, or undefined when the body could not be read whole. */
const bodyOf = (request: OutgoingRequest) => request.unreadable ? undefined : createHash("sha256").update(request.body ?? "").digest("hex");
/** Whether two of these can be told apart: not when a stream or a file carries what matters. Usage data to another company may. */
const comparable = (request: OutgoingRequest) => !!request.foreign || !(request.unreadable || (/multipart/i.test(request.contentType ?? "") && /filename="[^"]/.test(request.body ?? "")));
const same = (a: string | undefined, b: string | undefined) => a === undefined || b === undefined || a === b;

function read(request: Request): OutgoingRequest {
  let body: string | null = null;
  let unreadable = false;
  const headers = request.headers();
  try {
    body = request.postDataBuffer()?.toString("utf8") ?? null;
    // An empty body with a content type is one the browser streams: it does not show us what is in it.
    unreadable = !body && (Number(headers["content-length"] ?? 0) > 0 || (!!headers["content-type"] && headers["content-length"] !== "0" && !/^(GET|HEAD|DELETE)$/.test(request.method())));
  } catch {
    unreadable = true;
  }
  return { method: request.method(), url: request.url(), body, contentType: headers["content-type"], unreadable, action: namedAction(headers), override: overriddenMethod(headers), foreign: isForeign(request.url(), pageOf(request)?.url(), headers), beacon: request.resourceType() === "ping" };
}

function isTopFrame(request: Request): boolean {
  // No frame yet: the first page load of a new tab.
  try { return request.frame().parentFrame() === null; } catch { return request.isNavigationRequest(); }
}

function pageOf(request: Request): Page | undefined {
  try { return request.frame().page(); } catch { return undefined; }
}
