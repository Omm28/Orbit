// The MCP server with a real agent and browser (scripted model): a blocked
// action must come back refused, with no one asked.
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import { beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createOrbitMcpServer } from "../../src/mcp/server";
import { Agent } from "../../src/agent/Agent";
import { act, idOf, scriptedModel } from "../support/scriptedModel";

const mock = (file: string) => pathToFileURL(path.join(__dirname, "../evals/mock_pages", file)).href;

beforeAll(() => {
  delete process.env.NON_INTERACTIVE; // the server must refuse on its own
  const policyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-policy-")), "policy.json");
  fs.writeFileSync(policyFile, JSON.stringify({ allowFileUrls: true }));
  process.env.ORBIT_POLICY = policyFile;
});

describe("MCP server, end to end", () => {
  it("refuses a blocked action without prompting and reports the guardrail", async () => {
    const llm = scriptedModel([
      () => act({ action: "navigate", url: mock("login.html") }),
      (p) => ({ subtasks: [], actions: [
        { action: "type", orbitId: idOf(p, 'id="username"'), text: "admin" },
        { action: "type", orbitId: idOf(p, 'id="password"'), text: "secret123" },
        { action: "click", orbitId: idOf(p, 'id="login-btn"') },
      ] }),
      (p) => act({ action: "click", orbitId: idOf(p, 'id="delete-btn"') }),
    ]);
    const server = createOrbitMcpServer({
      makeAgent: (o) => new Agent({ ...o, llm, screenshotDir: fs.mkdtempSync(path.join(os.tmpdir(), "orbit-mcp-")) }),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(a);

    const r = await client.callTool({ name: "browse", arguments: { task: "delete my account" } });
    expect(r.isError).toBe(true);
    expect(JSON.parse((r.content as any)[0].text).blocked.stage).toBe("pre-action");
  }, 60_000);
});
