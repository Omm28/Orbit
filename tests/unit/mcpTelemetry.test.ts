// The MCP server with ORBIT_OTEL=true, as a client starts it: its own
// process over stdio. A client may stop the server as soon as it has a
// result, so the run's trace must already be sent by then.
import fs from "fs";
import http from "http";
import os from "os";
import { spawn } from "child_process";
import path from "path";
import type { AddressInfo } from "net";
import { afterAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.join(__dirname, "../..");
// A real run takes screenshots: they go here, not into the repo.
const shots = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-mcp-test-"));
afterAll(() => fs.rmSync(shots, { recursive: true, force: true }));

describe("MCP server with tracing on", () => {
  it("has sent a browse call's trace by the time it returns the result, and returns the trace id", async () => {
    const received: string[] = [];
    const collector = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => { received.push(Buffer.concat(chunks).toString("latin1")); res.writeHead(200).end(); });
    });
    await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
    const { port } = collector.address() as AddressInfo;

    const client = new Client({ name: "t", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["-r", "ts-node/register/transpile-only", path.join(root, "src/mcp/stdio.ts")],
      cwd: root,
      stderr: "ignore",
      env: {
        ...process.env as Record<string, string>,
        ORBIT_OTEL: "true",
        PHOENIX_COLLECTOR_ENDPOINT: `http://127.0.0.1:${port}`,
        PHOENIX_PROJECT_NAME: "orbit-mcp-test",
        // A run that fails before the browser opens: no model, no browser, still a trace.
        LLM_PROVIDER: "gemini", GEMINI_API_KEY: "", LLM_BACKUP_PROVIDER: "",
      },
    });
    try {
      await client.connect(transport);
      const r = await client.callTool({ name: "browse", arguments: { task: "find the price of anything" } });
      const result = JSON.parse((r.content as any)[0].text);
      expect(r.isError).toBe(true);
      expect(result.traceId).toMatch(/^[0-9a-f]{32}$/);
      // Already at the collector: nothing waits for the next batch.
      const sent = received.join("");
      expect(sent).toContain("orbit.run");
      expect(sent).toContain("orbit-mcp-test");
      // The same trace: the id travels as 16 raw bytes.
      expect(sent).toContain(Buffer.from(result.traceId, "hex").toString("latin1"));
    } finally {
      await client.close();
      collector.close();
    }
  }, 60_000);
});

// A client that sends its request and closes stdin at once (a shell pipe, a
// quick script) must still get the result, traced or not.
describe("MCP server, client closes stdin during the run", () => {
  it.each([["off", false], ["on", true]])("still writes the result, with tracing %s", async (_, traced) => {
    // A local stand-in for Ollama that answers "finish" after a second.
    const model = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => setTimeout(() => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ message: { content: JSON.stringify({ subtasks: [], actions: [{ action: "finish", answer: "done by the stand-in" }] }) },
          prompt_eval_count: 10, eval_count: 5 }));
      }, 1_000));
    });
    const spans: string[] = [];
    const collector = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => { spans.push(Buffer.concat(chunks).toString("latin1")); res.writeHead(200).end(); });
    });
    const listen = async (server: http.Server) => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return (server.address() as AddressInfo).port;
    };
    const [modelPort, collectorPort] = [await listen(model), await listen(collector)];

    try {
      const child = spawn(process.execPath, ["-r", "ts-node/register/transpile-only", path.join(root, "src/mcp/stdio.ts")], {
        cwd: root,
        env: {
          ...process.env, ORBIT_OTEL: traced ? "true" : "false",
          // A real run opens a browser: leave no video, screenshots or HTML trace in the repo.
          RECORD_VIDEO: "false", ORBIT_TRACE: "false", SCREENSHOTS_DIR: shots,
          PHOENIX_COLLECTOR_ENDPOINT: `http://127.0.0.1:${collectorPort}`,
          LLM_PROVIDER: "ollama", OLLAMA_BASE_URL: `http://127.0.0.1:${modelPort}`, LLM_BACKUP_PROVIDER: "",
        },
      });
      let out = "";
      child.stdout.on("data", (d) => { out += d; });
      const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
      const send = (m: object) => child.stdin.write(JSON.stringify(m) + "\n");
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "browse", arguments: { task: "Say done", maxSteps: 2 } } });
      child.stdin.end();

      expect(await exited).toBe(0);
      const reply = out.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((m) => m.id === 2);
      expect(reply, `no browse result in: ${out}`).toBeDefined();
      expect(JSON.parse(reply.result.content[0].text)).toMatchObject({ success: true, answer: "done by the stand-in" });
      expect(spans.join("").includes("orbit.run")).toBe(traced);
    } finally {
      model.close();
      collector.close();
    }
  }, 60_000);
});
