// The MCP server as its own process, with a client that closes stdin while
// the run is going. The run opens a real browser, so this is a browser test.
import fs from "fs";
import http from "http";
import os from "os";
import { spawn } from "child_process";
import path from "path";
import type { AddressInfo } from "net";
import { afterAll, describe, expect, it } from "vitest";

const root = path.join(__dirname, "../..");
// A real run takes screenshots: they go here, not into the repo.
const shots = fs.mkdtempSync(path.join(os.tmpdir(), "orbit-mcp-test-"));
afterAll(() => fs.rmSync(shots, { recursive: true, force: true }));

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
