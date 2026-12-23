// ──────────────────────────────────────────────────
//  Orbit – Request guard
//  Pauses a request that would change something (an order, a payment, a
//  deletion, anything not known to be harmless) inside the browser, before
//  it is sent. It then waits for a yes or a no. What the user approves is
//  the paused request itself, so nothing can be swapped in between, and
//  nothing is ever sent twice.
//
//  It sees every HTTP request of the browser context, from any frame or
//  tab. It cannot see: WebSocket messages, the second hop of a server
//  redirect, or a GET that changes something on the server.
// ──────────────────────────────────────────────────

import { Request, Route } from "playwright";
import { logger } from "../utils/logger";
import { EffectKind, EffectRules, OutgoingRequest, Phase, classify, describeRequest, effectPhrase, hostOf } from "./effects";

export interface HeldRequest {
  readonly url:     string;
  readonly method:  string;
  readonly kind:    EffectKind;
  /** "This sends an order to shop.com (POST /api/orders · item: Aero 13)." */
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

const MAX_RECORDED = 200;
/** How long to wait for the answer to an approved request before looking at the page. */
const RESPONSE_WAIT_MS = 10_000;

export class RequestGuard {
  /** Every request that could change something, in order. */
  readonly sent: SentRequest[] = [];
  private queue: HeldRequest[] = [];
  private phase: Phase = "load";
  private closed = false;
  private navigationWaiters: (() => void)[] = [];
  /** Called as soon as a request is held, for callers that ask straight away. */
  onHeld?: (held: HeldRequest) => void;

  constructor(private readonly rules: EffectRules = {}, private readonly mask: (text: string) => string = (t) => t) {}

  /** Says what is about to happen in the browser; decides how an unknown request is judged. */
  enter(phase: Phase): void { this.phase = phase; }

  /** The oldest request still waiting for an answer. */
  get next(): HeldRequest | undefined { return this.queue[0]; }

  /** Resolves when a request that would replace a page is held; until it is answered, that page cannot be read. */
  navigationHeld(): Promise<void> {
    if (this.queue.some((h) => h.navigation)) return Promise.resolve();
    return new Promise((resolve) => this.navigationWaiters.push(resolve));
  }

  /** Refuses everything still waiting, now and from here on. Call before closing the browser. */
  async close(): Promise<void> {
    this.closed = true;
    for (const held of [...this.queue]) await held.refuse();
  }

  /** Returns once the request has been passed on or paused. */
  async handle(route: Route, request: Request): Promise<void> {
    const outgoing = read(request);
    const verdict = classify(outgoing, this.phase, this.rules);
    // A click that opens another page: from here on, requests are that page loading.
    if (request.isNavigationRequest() && isTopFrame(request) && !verdict.hold) this.phase = "load";
    if (!verdict.hold) {
      if (!/^(GET|HEAD|OPTIONS)$/i.test(outgoing.method)) this.track(request, this.record(outgoing, "passed", verdict.why));
      return route.fallback();
    }

    const summary = describeRequest(outgoing, this.mask);
    const phrase = effectPhrase(verdict.kind, outgoing.url);
    if (this.closed) {
      this.record(outgoing, "refused", "the run had ended");
      return route.abort("blockedbyclient");
    }
    logger.info(`[RequestGuard] Holding ${summary}: ${verdict.why}.`);

    const navigation = request.isNavigationRequest() && isTopFrame(request);
    let settled = false;
    const settle = () => {
      if (settled) return false;
      settled = true;
      this.queue = this.queue.filter((h) => h !== held);
      return true;
    };
    const held: HeldRequest = {
      url: outgoing.url,
      method: outgoing.method,
      kind: verdict.kind,
      navigation,
      reason: `This ${phrase}: ${summary}`,
      question: `This ${phrase}: ${summary}. Send it?`,
      send: async () => {
        if (!settle()) return false;
        if (request.failure()) {
          this.record(outgoing, "abandoned", "the page gave up waiting");
          return false;
        }
        const entry = this.record(outgoing, "approved", "the user said yes");
        try {
          await route.fallback();
        } catch {
          entry.decision = "abandoned";
          return false;
        }
        await this.track(request, entry);
        return true;
      },
      refuse: async () => {
        if (!settle()) return;
        this.record(outgoing, "refused", verdict.why);
        // "204 No Content" leaves the page and its form as they are; an abort would show an error page.
        await (navigation ? route.fulfill({ status: 204 }) : route.abort("blockedbyclient")).catch(() => undefined);
      },
    };
    this.queue.push(held);
    if (navigation) for (const resolve of this.navigationWaiters.splice(0)) resolve();
    this.onHeld?.(held);
  }

  private record(request: OutgoingRequest, decision: SentRequest["decision"], why: string): SentRequest {
    const entry: SentRequest = { method: request.method, summary: `${hostOf(request.url)} · ${describeRequest(request, this.mask)}`, decision, why };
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

function read(request: Request): OutgoingRequest {
  let body: string | null = null;
  let unreadable = false;
  try {
    body = request.postData();
    const length = Number(request.headers()["content-length"] ?? 0);
    unreadable = !body && (length > 0 || /multipart/.test(request.headers()["content-type"] ?? ""));
  } catch {
    unreadable = true;
  }
  return { method: request.method(), url: request.url(), body, contentType: request.headers()["content-type"], unreadable };
}

function isTopFrame(request: Request): boolean {
  try { return request.frame().parentFrame() === null; } catch { return false; }
}
