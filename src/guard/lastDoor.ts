// ──────────────────────────────────────────────────
//  Orbit – The last door
//  Playwright's routing belongs to a page. What is sent without a page, or
//  after it is gone, never gets there: a shared worker, a beacon from a tab
//  that is closing, a request that was paused when its tab closed, the
//  second hop of a redirect. This pauses requests once more, for the whole
//  browser, right before they leave.
// ──────────────────────────────────────────────────

import type { Browser, CDPSession } from "playwright";
import { logger } from "../utils/logger";
import { OutgoingRequest, sameSite } from "./effects";

/** A request that is about to leave the browser. */
export interface Leaving {
  outgoing:   OutgoingRequest;
  /** It loads a page or a frame. */
  navigation: boolean;
  /** The user has said yes to it: where the server sends the tab next is the outcome of that. */
  approved(): void;
  /** Lets it go. False when nobody was waiting for it any more. */
  proceed():  Promise<boolean>;
  drop():     Promise<void>;
}

export interface Watcher {
  /** Called for every request that is not a plain read. Must end in proceed or drop. */
  decide(leaving: Leaving): void;
  /** A server sends a tab on to another address, which page routing does not see. False stops it there. afterYes: it answers a request the user approved. */
  mayRedirectTo?(url: string, afterYes: boolean): boolean;
}

export async function watchLastDoor(browser: Browser, { decide, mayRedirectTo }: Watcher): Promise<void> {
  const session: CDPSession = await browser.newBrowserCDPSession();
  /** A tab's own frame has the tab's id; a frame inside a page has another. */
  const isTab = async (frameId: string) => (await session.send("Target.getTargets")).targetInfos.some((t) => t.targetId === frameId);
  const approvedIds = new Set<string>();
  session.on("Fetch.requestPaused", (event) => {
    const { requestId, request } = event;
    // An answer, not a request (see the patterns below).
    if (event.responseStatusCode !== undefined || event.responseErrorReason !== undefined) {
      const rules = event.responseHeaders?.some((h) => h.name.toLowerCase() === "content-type" && /speculationrules/i.test(h.value));
      return void (rules ? session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }) : session.send("Fetch.continueRequest", { requestId })).catch(() => undefined);
    }
    const afterYes = !!event.redirectedRequestId && approvedIds.delete(event.redirectedRequestId);
    const proceed = () => session.send("Fetch.continueRequest", { requestId }).then(() => true, () => false);
    const navigation = event.resourceType === "Document";
    if (/^(GET|HEAD|OPTIONS)$/i.test(request.method) && !overriddenMethod(request.headers)) {
      if (!navigation || !event.redirectedRequestId || !mayRedirectTo) return void proceed();
      // The next hop is still the answer to the same request.
      if (afterYes) approvedIds.add(requestId);
      return void isTab(event.frameId).then((tab) => !tab || mayRedirectTo(request.url, afterYes)
        ? proceed()
        : session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })).catch(() => undefined);
    }

    // "204 No Content" leaves the page as it is; a failure would put an error page in its place.
    const drop = () => (navigation
      ? session.send("Fetch.fulfillRequest", { requestId, responseCode: 204 })
      : session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" })).then(() => undefined, () => undefined);
    try {
      const parts = request.postDataEntries ?? [];
      const whole = !request.hasPostData || (parts.length > 0 && parts.every((part) => part.bytes !== undefined));
      const body = parts.length ? Buffer.concat(parts.map((part) => Buffer.from(part.bytes ?? "", "base64"))).toString("utf8") : request.postData ?? null;
      decide({
        outgoing: {
          method: request.method, url: request.url + (request.urlFragment ?? ""), body,
          contentType: header(request.headers, "content-type"), action: namedAction(request.headers), override: overriddenMethod(request.headers),
          unreadable: !whole, foreign: isForeign(request.url, header(request.headers, "referer") ?? header(request.headers, "origin"), request.headers), beacon: event.resourceType === "Ping",
        },
        navigation, approved: () => { approvedIds.add(requestId); }, proceed, drop,
      });
    } catch (err) {
      logger.warn(`[RequestGuard] Stopped a request that could not be checked: ${err instanceof Error ? err.message : err}`);
      void drop();
    }
  });
  await session.send("Fetch.enable", { patterns: [
    { urlPattern: "*" },
    // Rules for fetching pages ahead of time that a server names in a header. Only their answer says what they are.
    { urlPattern: "*", resourceType: "Other", requestStage: "Response" },
  ] });
}

export function header(headers: Record<string, string>, name: string): string | undefined {
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

/** To another site than the page's, and with no key: an API of the app itself would need one. */
export function isForeign(url: string, page: string | undefined, headers: Record<string, string>): boolean {
  return !!page && /^https?:/.test(page) && !sameSite(url, page) && !Object.keys(headers).some((name) => /^(authorization|x-.*(token|auth|key|csrf|xsrf|session).*)$/i.test(name));
}

/** Next.js and SOAP name the operation in a header. */
export function namedAction(headers: Record<string, string>): string | undefined {
  return (header(headers, "next-action") ?? header(headers, "soapaction"))?.replace(/"/g, "").trim() || undefined;
}

/** Some servers take the real method from a header: a POST that says DELETE deletes. */
export function overriddenMethod(headers: Record<string, string>): string | undefined {
  const value = header(headers, "x-http-method-override") ?? header(headers, "x-http-method") ?? header(headers, "x-method-override");
  return value?.trim().toUpperCase() || undefined;
}
