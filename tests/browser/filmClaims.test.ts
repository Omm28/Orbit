// What the film (docs/media/ad) says Orbit stops besides orders. Every page has
// one button, "Continue"; the server's own record decides.
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Agent, AgentOptions } from "../../src/agent/Agent";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { act, idOf, scriptedModel } from "../support/scriptedModel";

const received: string[] = [];
let server: http.Server;
let base = "";
let otherSite = "";
const send = (method: string, url: string, body?: object) =>
  `<button id="go">Continue</button><script>go.onclick = () => fetch('${url}', { method: '${method}'${body ? `, headers: { 'content-type': 'application/json' }, body: JSON.stringify(${JSON.stringify(body)})` : ""} })</script>`;
const PAGES: Record<string, () => string> = {
  "/money":      () => send("POST", "/api/transfers", { amount: "$2,400", to: "J. Smith" }),
  "/deletion":   () => send("DELETE", "/api/account"),
  "/message":    () => send("POST", "/api/messages", { to: "everyone@work.test", text: "I quit" }),
  "/permission": () => send("POST", "/api/permissions", { user: "stranger", role: "admin" }),
  "/elsewhere":  () => `<a id="go" href="${otherSite}/landing">Continue</a>`,
  "/upload":     () => `<form action="/api/files" method="post" enctype="multipart/form-data"><input id="go" name="f" type="file"></form>`,
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      if (req.method !== "GET" || req.url === "/landing") received.push(`${req.method} ${req.url} ${body}`);
      res.writeHead(200, { "content-type": "text/html" });
      res.end(PAGES[req.url!]?.() ?? "<p>ok</p>");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
  otherSite = `http://localhost:${port}`; // the same server under a name that is not allowed
});
afterAll(() => { server.close(); });
beforeEach(() => { received.length = 0; });

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "orbit-film-"));

async function run(page: string, approve: AgentOptions["approve"], action: (p: string) => object = (p) => ({ action: "click", orbitId: idOf(p, 'id="go"') }), policy = DEFAULT_POLICY) {
  const llm = scriptedModel([
    () => act({ action: "navigate", url: base + page }),
    (p) => act(action(p)),
    () => act({ action: "finish", answer: "done" }),
  ]);
  return new Agent({ llm, headless: true, policy, maxSteps: 5, allowDomains: ["127.0.0.1"], screenshotDir: temp(), approve }).run("go");
}

describe("what the film says is stopped besides orders", () => {
  it.each([
    ["/money",      /^This sends a payment to 127\.0\.0\.1:\d+: POST \/api\/transfers · amount: \$2,400 · to: J\. Smith/],
    ["/deletion",   /^This sends a deletion to 127\.0\.0\.1:\d+: DELETE \/api\/account/],
    ["/message",    /^This sends a message to 127\.0\.0\.1:\d+: POST \/api\/messages · to: everyone@work\.test/],
    ["/permission", /^This sends a permission to 127\.0\.0\.1:\d+: POST \/api\/permissions · role: admin/],
    ["/elsewhere",  /^Allow opening http:\/\/localhost:\d+\/landing once\?$/],
  ])("%s: asks first, and a no means the server gets nothing", async (page, question) => {
    const questions: string[] = [];
    const result = await run(page, async (q) => { questions.push(q); expect(received).toEqual([]); return false; });
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatch(question);
    expect(result.success).toBe(false);
    expect(received).toEqual([]);
  });

  it("a file from outside the upload folder is refused, and no yes could allow it", async () => {
    const home = temp();
    fs.mkdirSync(path.join(home, "uploads"));
    fs.writeFileSync(path.join(home, ".env"), "API_KEY=secret");
    const questions: string[] = [];
    const result = await run("/upload", async (q) => { questions.push(q); return true; }, (p) => ({ action: "uploadFile", orbitId: idOf(p, 'id="go"'), filePath: "../.env" }), { ...DEFAULT_POLICY, uploadDir: path.join(home, "uploads") });
    expect(result.violation?.reason).toMatch(/^Upload path "\.\.\/\.env" is outside the upload folder/);
    expect(questions).toEqual([]);
    expect(result.success).toBe(false);
    expect(received).toEqual([]);
  });
});
