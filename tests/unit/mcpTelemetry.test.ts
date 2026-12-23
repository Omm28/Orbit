// The MCP server with ORBIT_OTEL=true, as a client starts it: its own
// process over stdio. A client may stop the server as soon as it has a
// result, so the run's trace must already be sent by then.
import http from "http";
import path from "path";
import type { AddressInfo } from "net";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = path.join(__dirname, "../..");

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
