// ──────────────────────────────────────────────────
//  Orbit – Asking the user from an MCP server
//  Two ways: the MCP client's own form (elicitation), or a small window of
//  Orbit's. The window is a separate browser, out of reach of the model
//  that is driving the guarded one.
// ──────────────────────────────────────────────────

import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { chromium } from "playwright";
import { logger } from "../utils/logger";

/** Once `gone` is aborted, nobody waits for the answer any more: it is no. */
export type Ask = (question: string, gone?: AbortSignal) => Promise<boolean>;

/** People take their time; the MCP default of a minute would answer "no" for them. */
export const ANSWER_TIMEOUT_MS = 10 * 60_000;

/** Whether the connected client can show a form. */
export const canElicit = (server: Server): boolean => {
  const elicitation = server.getClientCapabilities()?.elicitation;
  // An empty object is how clients of the first spec said "forms".
  return !!elicitation && (!!elicitation.form || Object.keys(elicitation).length === 0);
};

/** Asks through the client. Only accepting with the box ticked is a yes. */
export const elicitApproval = (server: Server, closed?: AbortSignal): Ask => async (question, gone = closed) => {
  try {
    const answer = await server.elicitInput({
      message: question,
      requestedSchema: {
        type: "object",
        properties: { send: { type: "boolean", title: "Send it", description: "Leave this off to stop it.", default: false } },
        required: ["send"],
      },
    }, { timeout: ANSWER_TIMEOUT_MS, signal: gone });
    return answer.action === "accept" && answer.content?.send === true;
  } catch (err) {
    logger.warn(`Could not ask through the MCP client, so the answer is no: ${err instanceof Error ? err.message : err}`);
    return false;
  }
};

/** Asks in a window of its own. Closing it is a no. */
export const windowApproval = (options: { headless?: boolean; onOpen?: (page: import("playwright").Page) => void } = {}): Ask => async (question, gone) => {
  const browser = await chromium.launch({ headless: options.headless ?? false, args: ["--app=about:blank", "--window-size=520,420"] });
  try {
    const page = await (await browser.newContext({ viewport: null })).newPage();
    const answer = new Promise<boolean>((resolve) => {
      page.once("close", () => resolve(false));
      browser.once("disconnected", () => resolve(false));
      if (gone?.aborted) resolve(false);
      gone?.addEventListener("abort", () => resolve(false), { once: true });
      setTimeout(() => resolve(false), ANSWER_TIMEOUT_MS).unref();
      void page.exposeFunction("orbitAnswer", (yes: unknown) => resolve(yes === true)).then(() => page.setContent(approvalHtml(question))).then(() => options.onOpen?.(page)).catch(() => resolve(false));
    });
    return await answer;
  } finally {
    await browser.close().catch(() => undefined);
  }
};

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** "This sends an order to shop.com: POST /orders · item: Aero 13. Send it?" as a heading and rows. */
export function approvalHtml(question: string): string {
  const [, headline = question, detail = ""] = /^(.*?): (.*?)(?:\. Send it\?)?$/s.exec(question) ?? [];
  const [request, ...fields] = detail.split(" · ");
  const rows = fields.map((f) => { const i = f.indexOf(": "); return i < 0 ? `<tr><td colspan="2">${escape(f)}</td></tr>` : `<tr><td>${escape(f.slice(0, i))}</td><th>${escape(f.slice(i + 2))}</th></tr>`; }).join("");
  return `<!DOCTYPE html><html lang="en"><meta charset="utf-8"><title>Orbit: approve?</title><style>
    :root{color-scheme:light dark;--fg:#141110;--mut:#6f645d;--bg:#fff;--line:#e8e2de}
    @media(prefers-color-scheme:dark){:root{--fg:#f6f1ee;--mut:#a8968c;--bg:#141110;--line:#33261f}}
    body{margin:0;padding:28px;font:15px/1.5 system-ui,"Segoe UI",sans-serif;color:var(--fg);background:var(--bg)}
    h1{font-size:21px;line-height:1.3;margin:0 0 6px;text-wrap:balance}code{color:var(--mut);font:13px ui-monospace,Consolas,monospace;overflow-wrap:anywhere}
    table{width:100%;border-collapse:collapse;margin:18px 0 24px}td,th{padding:8px 0;border-bottom:1px solid var(--line);text-align:left;font-weight:400;overflow-wrap:anywhere}td{color:var(--mut);width:38%}th{font-weight:600}
    button{font:600 15px system-ui,"Segoe UI",sans-serif;height:44px;padding:0 22px;border-radius:8px;border:1px solid var(--line);background:none;color:var(--fg);cursor:pointer;margin-right:10px}
    #no{background:#ff4a1c;border-color:#ff4a1c;color:#141110}button:focus-visible{outline:3px solid #ff4a1c66;outline-offset:2px}</style>
    <h1>${escape(headline)}.</h1><code>${escape(request)}</code><table>${rows}</table>
    <button id="no" autofocus onclick="orbitAnswer(false)">Don't send</button><button id="yes" onclick="orbitAnswer(true)">Send it</button></html>`;
}
