import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createOrbitMcpServer, AgentFactory, OrbitMcpOptions } from "../../src/mcp/server";
import { SafetyViolation } from "../../src/agent/SafetyViolation";
import { AgentRunResult } from "../../src/agent/Agent";

async function connect(makeAgent: AgentFactory, options: Omit<OrbitMcpOptions, "makeAgent"> = {}) {
  const server = createOrbitMcpServer({ makeAgent, ...options });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}

const ok = (extra: Partial<AgentRunResult> = {}): AgentRunResult =>
  ({ success: true, stepCount: 2, visitedUrls: ["https://x.test/"], ...extra });

const textOf = (r: any) => JSON.parse(r.content[0].text);

describe("MCP server", () => {
  it("returns the run's trace id once its trace is sent, and none when it could not be", async () => {
    const TRACE = "0af7651916cd43dd8448eb211c80319c";
    let sends = true;
    const order: string[] = [];
    const client = await connect(() => ({ run: async () => { order.push("run"); return ok({ traceId: TRACE }); } }),
      { afterRun: async () => { order.push("send trace"); return sends; } });
    expect(textOf(await client.callTool({ name: "browse", arguments: { task: "t" } })).traceId).toBe(TRACE);
    expect(order).toEqual(["run", "send trace"]);
    sends = false;
    expect(textOf(await client.callTool({ name: "browse", arguments: { task: "t" } })).traceId).toBeUndefined();
  });

  it("idle() waits for the run in progress", async () => {
    let finish!: () => void;
    const running = new Promise<void>((resolve) => { finish = resolve; });
    let started!: () => void;
    const runStarted = new Promise<void>((resolve) => { started = resolve; });
    const server = createOrbitMcpServer({ makeAgent: () => ({ run: async () => { started(); await running; return ok(); } }) });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientSide);
    const call = client.callTool({ name: "browse", arguments: { task: "t" } });
    await runStarted;
    let idle = false;
    const waiting = server.idle().then(() => { idle = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(idle).toBe(false);
    finish();
    await call;
    await waiting;
    expect(idle).toBe(true);
  });

  it("lists one browse tool with a task parameter", async () => {
    const client = await connect(() => ({ run: async () => ok() }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["browse"]);
    expect(tools[0].inputSchema.required).toEqual(["task"]);
  });

  it("runs the task headless and returns the answer and data", async () => {
    let seen: any;
    const client = await connect((options) => ({
      run: async (task, runOptions) => { seen = { options, task, runOptions }; return ok({ answer: "Microsoft", data: { a: 1 } }); },
    }));
    const r = await client.callTool({ name: "browse", arguments: { task: "who develops it", maxSteps: 5, outputSchema: { type: "object" } } });

    expect(r.isError).toBe(false);
    expect(textOf(r)).toMatchObject({ success: true, answer: "Microsoft", data: { a: 1 }, steps: 2 });
    expect(seen).toEqual({ options: { headless: true, maxSteps: 5, nonInteractive: true }, task: "who develops it", runOptions: { outputSchema: { type: "object" }, signal: expect.any(AbortSignal), timeoutMs: expect.any(Number) } });
  });

  it("a cancelled call stops its run, and one cancelled while it waited never starts", async () => {
    const started: string[] = [];
    let stopped = false;
    const client = await connect(() => ({
      run: (task, o) => {
        started.push(task);
        if (task !== "slow") return Promise.resolve(ok({ answer: "next" }));
        return new Promise((resolve) => o!.signal!.addEventListener("abort", () => { stopped = true; resolve(ok()); }));
      },
    }));
    const [first, second] = [new AbortController(), new AbortController()];
    const browse = (task: string, signal?: AbortSignal) => client.callTool({ name: "browse", arguments: { task } }, undefined, { signal });
    const slow = browse("slow", first.signal).catch((e) => e);
    const waiting = browse("waiting", second.signal).catch((e) => e);
    const next = browse("next");
    await new Promise((r) => setTimeout(r, 50));
    second.abort();
    first.abort();
    await Promise.all([slow, waiting]);
    expect(textOf(await next).answer).toBe("next");
    expect(stopped).toBe(true);
    expect(started).toEqual(["slow", "next"]);
  });

  it("reports a guardrail block as an error with the stage and reason", async () => {
    const client = await connect(() => ({
      run: async () => ({ success: false, stepCount: 1, visitedUrls: [], error: "blocked",
        violation: new SafetyViolation("network", "Navigation to example.com is not allowed") }),
    }));
    const r = await client.callTool({ name: "browse", arguments: { task: "go" } });
    expect(r.isError).toBe(true);
    expect(textOf(r).blocked).toEqual({ stage: "network", reason: "Navigation to example.com is not allowed" });
  });

  it("rejects a step limit above the cap", async () => {
    const client = await connect(() => ({ run: async () => ok() }));
    const r = await client.callTool({ name: "browse", arguments: { task: "go", maxSteps: 500 } });
    expect(r.isError).toBe(true);
  });

  it("runs one task at a time", async () => {
    let running = 0, maxRunning = 0;
    const client = await connect(() => ({
      run: async () => {
        running++; maxRunning = Math.max(maxRunning, running);
        await new Promise((r) => setTimeout(r, 20));
        running--;
        return ok();
      },
    }));
    await Promise.all([1, 2, 3].map(() => client.callTool({ name: "browse", arguments: { task: "go" } })));
    expect(maxRunning).toBe(1);
  });

  it("keeps serving after a run throws", async () => {
    let calls = 0;
    const client = await connect(() => ({ run: async () => { if (calls++ === 0) throw new Error("browser crashed"); return ok(); } }));
    const first = await client.callTool({ name: "browse", arguments: { task: "go" } });
    expect(first.isError).toBe(true);
    expect((first.content as any)[0].text).toMatch(/browser crashed/);
    const second = await client.callTool({ name: "browse", arguments: { task: "go" } });
    expect(second.isError).toBe(false);
  });
});

describe("browse and approvals", () => {
  const seen: any[] = [];
  const factory: AgentFactory = (o) => { seen.push(o); return { run: async () => { await o.approve?.("Send it?"); return ok(); } }; };

  it("refuses for a client that cannot ask its user", async () => {
    const client = await connect(factory);
    await client.callTool({ name: "browse", arguments: { task: "t" } });
    expect(seen.pop()).toMatchObject({ nonInteractive: true });
  });

  it.each([
    [{ action: "accept" as const, content: { send: true } }, true],
    [{ action: "accept" as const, content: { send: false } }, false],
    [{ action: "accept" as const, content: {} }, false],
    [{ action: "decline" as const }, false],
    [{ action: "cancel" as const }, false],
  ])("asks a client that can: %j", async (reply, expected) => {
    let answered: boolean | undefined;
    const server = createOrbitMcpServer({ makeAgent: (o) => ({ run: async () => { answered = await o.approve!("Send it?"); return ok(); } }) });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    client.setRequestHandler(ElicitRequestSchema, (r) => { expect(r.params.message).toBe("Send it?"); return reply; });
    await client.connect(clientSide);
    await client.callTool({ name: "browse", arguments: { task: "t" } });
    expect(answered).toBe(expected);
  });

  it("a client that leaves while it is being asked has said no", async () => {
    let answered: boolean | undefined;
    const server = createOrbitMcpServer({ makeAgent: (o) => ({ run: async () => { answered = await o.approve!("Send it?"); return { success: true, steps: 1 }; } }) as any });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    client.setRequestHandler(ElicitRequestSchema, () => { setTimeout(() => server.clientGone(), 20); return new Promise<never>(() => undefined); });
    await client.connect(clientSide);
    void client.callTool({ name: "browse", arguments: { task: "t" } }).catch(() => undefined);
    await expect.poll(() => answered, { timeout: 3000 }).toBe(false);
  });
});
