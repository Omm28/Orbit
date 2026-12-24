// `orbit guard` as a client starts it: a process that speaks MCP on stdio.
import http from "http";
import type { AddressInfo } from "net";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const PLAYWRIGHT_MCP = path.resolve("node_modules/@playwright/mcp/cli.js");
const text = (r: any): string => r.content.map((c: any) => c.text ?? "").join("\n");
const orders: string[] = [];
let shop: http.Server;
let base = "";
beforeAll(async () => {
  shop = http.createServer((req, res) => {
    if (req.method === "POST") orders.push(req.url!);
    res.setHeader("content-type", "text/html");
    res.end(`<button onclick="fetch('/api/orders', { method: 'POST', body: 'item=x' })">Continue</button>`);
  });
  await new Promise<void>((r) => shop.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(shop.address() as AddressInfo).port}`;
});
afterAll(() => { shop.close(); });
beforeEach(() => { orders.length = 0; });

describe("orbit guard, the command", () => {
  const guard = (...args: string[]) => new StdioClientTransport({
    command: process.execPath, args: ["-r", "ts-node/register/transpile-only", "src/cli.ts", "guard", "--headless", ...args], env: getDefaultEnvironment(), stderr: "ignore",
  });

  it("greets the client without waiting for the browser or the server behind it", async () => {
    const client = new Client({ name: "test", version: "1" });
    // This server never says a word; the first real one is a download away.
    await client.connect(guard("--", process.execPath, "-e", "setInterval(() => {}, 1000)"), { timeout: 30_000 });
    expect(client.getServerVersion()?.name).toBe("orbit-guard");
    await client.close();
  });

  it("says why when the server behind it does not exist", async () => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(guard("--", "no-such-browser-server"));
    await expect(client.listTools()).rejects.toThrow();
    await client.close();
  });

  it("serves the guarded tools over stdio", async () => {
    const client = new Client({ name: "test", version: "1" }, { capabilities: { elicitation: {} } });
    client.setRequestHandler(ElicitRequestSchema, () => ({ action: "decline" as const }));
    await client.connect(guard("--", process.execPath, PLAYWRIGHT_MCP));
    await client.callTool({ name: "browser_navigate", arguments: { url: base } });
    const ref = /button "Continue"[^\n]*\[ref=(\w+)\]/.exec(text(await client.callTool({ name: "browser_snapshot", arguments: {} })))![1];
    expect(text(await client.callTool({ name: "browser_click", arguments: { element: "Continue", target: ref } }))).toContain("NOT SENT");
    expect(orders).toEqual([]);
    await client.close();
  });
});
