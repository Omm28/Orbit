import { execFileSync } from "child_process";
import http from "http";
import path from "path";
import net from "net";
import type { AddressInfo } from "net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { trace } from "@opentelemetry/api";
import { startTelemetry, telemetryConfig } from "../../src/telemetry/setup";
import { RunTelemetry } from "../../src/telemetry/RunTelemetry";
import { logger } from "../../src/utils/logger";
import { recordSpans } from "../support/memorySpans";

const ENV = ["ORBIT_OTEL", "OTEL_SDK_DISABLED", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT",
  "PHOENIX_COLLECTOR_ENDPOINT", "PHOENIX_API_KEY", "PHOENIX_PROJECT_NAME", "OTEL_SERVICE_NAME"];
afterEach(() => { for (const name of ENV) delete process.env[name]; vi.restoreAllMocks(); });

describe("telemetryConfig: where traces go", () => {
  it("defaults to Phoenix on this machine, project orbit", () => {
    expect(telemetryConfig({})).toEqual({
      endpoint: "http://localhost:6006/v1/traces", phoenixUrl: "http://localhost:6006",
      project: "orbit", service: "orbit", headers: {},
    });
  });

  it("takes the first of the OTLP traces URL, the OTLP base URL and Phoenix's own setting", () => {
    const all = {
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector:4318/custom/path",
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://otlp:4318/",
      PHOENIX_COLLECTOR_ENDPOINT: "https://phoenix.example.com/",
    };
    expect(telemetryConfig(all)).toMatchObject({ endpoint: "http://collector:4318/custom/path", phoenixUrl: undefined });
    const { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, ...rest } = all;
    expect(telemetryConfig(rest)).toMatchObject({ endpoint: "http://otlp:4318/v1/traces", phoenixUrl: undefined });
    expect(telemetryConfig({ PHOENIX_COLLECTOR_ENDPOINT: "https://phoenix.example.com/" }))
      .toMatchObject({ endpoint: "https://phoenix.example.com/v1/traces", phoenixUrl: "https://phoenix.example.com" });
  });

  it("sends a Phoenix API key as a bearer token, and takes the project and service names", () => {
    expect(telemetryConfig({ PHOENIX_API_KEY: "k-123", PHOENIX_PROJECT_NAME: "shop-agent", OTEL_SERVICE_NAME: "orbit-ci" }))
      .toMatchObject({ headers: { authorization: "Bearer k-123" }, project: "shop-agent", service: "orbit-ci" });
  });

  it("ignores empty values", () => {
    expect(telemetryConfig({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: " ", PHOENIX_PROJECT_NAME: "" }))
      .toMatchObject({ endpoint: "http://localhost:6006/v1/traces", project: "orbit" });
  });
});

describe("startTelemetry", () => {
  it("stays off unless asked, and when the SDK is disabled", () => {
    expect(startTelemetry()).toBeUndefined();
    process.env.ORBIT_OTEL = "false";
    expect(startTelemetry()).toBeUndefined();
    process.env.ORBIT_OTEL = "true";
    process.env.OTEL_SDK_DISABLED = "true";
    expect(startTelemetry()).toBeUndefined();
    expect(startTelemetry({ enabled: true })).toBeUndefined();
  });

  it("sends a run's spans to the collector as OTLP protobuf, with Orbit's resource", async () => {
    const received: { path?: string; type?: string; body: Buffer }[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        received.push({ path: req.url, type: req.headers["content-type"], body: Buffer.concat(chunks) });
        res.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    process.env.PHOENIX_COLLECTOR_ENDPOINT = `http://127.0.0.1:${port}`;
    process.env.PHOENIX_PROJECT_NAME = "orbit-test-project";
    const warn = vi.spyOn(logger, "warn");
    try {
      const telemetry = startTelemetry({ enabled: true })!;
      expect(startTelemetry({ enabled: true })).toBe(telemetry); // once per process
      expect(await telemetry.reachable).toBe(true);
      const run = new RunTelemetry("Find the price", (t) => t, { runId: "r", model: "m", provider: "gemini", maxSteps: 1 });
      run.endRun({ success: true, steps: 0, answer: "$42" });
      expect(telemetry.traceUrl(run.traceId!)).toBe(`http://127.0.0.1:${port}/redirects/traces/${run.traceId}`);
      expect(await telemetry.traceLine(run.traceId!)).toBe(`Phoenix  http://127.0.0.1:${port}/redirects/traces/${run.traceId}`);
      await telemetry.shutdown();
    } finally {
      server.close();
    }
    expect(warn).not.toHaveBeenCalled();
    expect(received.map((r) => [r.path, r.type])).toEqual([["/v1/traces", "application/x-protobuf"]]);
    const body = received[0].body.toString("latin1");
    for (const text of ["orbit.run", "Find the price", "$42", "orbit-test-project", "openinference.project.name"]) expect(body).toContain(text);
    // Back to no SDK: later spans record nothing.
    expect(trace.getTracer("x").startSpan("after").isRecording()).toBe(false);
  });

  it("never fails a run when the collector is down: one warning, before the run, says where the spans could not go", async () => {
    // A port nothing listens on.
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    process.env.PHOENIX_COLLECTOR_ENDPOINT = `http://127.0.0.1:${port}`;
    const warn = vi.spyOn(logger, "warn");

    const telemetry = startTelemetry({ enabled: true })!;
    // Said at the start, before the run.
    expect(await telemetry.reachable).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(`Could not send the OpenTelemetry trace to http://127.0.0.1:${port}/v1/traces ` +
      `(nothing is listening on 127.0.0.1:${port}). Is Phoenix running? Start it with: phoenix serve`);
    // No link to a trace that never got there.
    expect(await telemetry.traceLine("0af7651916cd43dd8448eb211c80319c")).toBeUndefined();

    new RunTelemetry("task", (t) => t, { runId: "r", model: "m", provider: "gemini", maxSteps: 1 }).endRun({ success: true, steps: 0 });
    const started = Date.now();
    await expect(telemetry.shutdown()).resolves.toBeUndefined();
    // Not held up by the exporter's retries, and not said twice.
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(warn).toHaveBeenCalledTimes(1);
    await telemetry.shutdown(); // a second call does nothing
    expect(warn).toHaveBeenCalledTimes(1);
  }, 15_000);

  it.each([
    ["refuses the key", 401, "(Unauthorized). Check PHOENIX_API_KEY."],
    ["fails", 500, "(Internal Server Error). Phoenix is running but refused the trace: its log says why."],
    ["never answers", 0, "(Request timed out). Phoenix accepted the connection but did not answer in time: is the address the right one?"],
  ])("a collector that %s says so once, with what to check", async (_, status, said) => {
    // status 0: accept the request and never answer.
    const server = http.createServer((req, res) => { req.resume(); req.on("end", () => { if (status) res.writeHead(status).end(); }); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    process.env.PHOENIX_COLLECTOR_ENDPOINT = `http://127.0.0.1:${port}`;
    const warn = vi.spyOn(logger, "warn");
    try {
      const telemetry = startTelemetry({ enabled: true })!;
      expect(await telemetry.reachable).toBe(true);
      const run = new RunTelemetry("task", (t) => t, { runId: "r", model: "m", provider: "gemini", maxSteps: 1 });
      run.endRun({ success: true, steps: 0 });
      // No link to a trace that did not go in.
      expect(await telemetry.traceLine(run.traceId!)).toBeUndefined();
      await telemetry.shutdown();
    } finally {
      server.closeAllConnections();
      server.close();
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(`Could not send the OpenTelemetry trace to http://127.0.0.1:${port}/v1/traces ${said}`);
  }, 15_000);
});

describe("flush(): did the run's trace get there?", () => {
  const run = (task: string) => {
    const t = new RunTelemetry(task, (x) => x, { runId: "r", model: "m", provider: "gemini", maxSteps: 1 });
    t.endRun({ success: true, steps: 0 });
    return t;
  };

  it("yes, once a collector that was not running at the start is up (an MCP server started before Phoenix)", async () => {
    // Find a free port, leave it closed for the start-up check, then listen on it.
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    process.env.PHOENIX_COLLECTOR_ENDPOINT = `http://127.0.0.1:${port}`;
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const telemetry = startTelemetry({ enabled: true })!;
    expect(await telemetry.reachable).toBe(false);

    const received: string[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => { received.push(Buffer.concat(chunks).toString("latin1")); res.writeHead(200).end(); });
    });
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_100)); // past the once-a-second re-check
      const t = run("late collector");
      expect(await telemetry.flush()).toBe(true);
      expect(received.join("")).toContain("late collector");
      expect(await telemetry.traceLine(t.traceId!)).toContain(t.traceId);
      await telemetry.shutdown();
    } finally {
      server.close();
    }
  }, 15_000);

  it("no, when any batch of it was refused; and yes again for the next run once batches go in", async () => {
    let refuse = true;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(refuse ? 400 : 200).end());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.PHOENIX_COLLECTOR_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const telemetry = startTelemetry({ enabled: true })!;
    try {
      run("first part");
      await new Promise((resolve) => setTimeout(resolve, 1_500)); // the 1-second batch goes out, refused
      refuse = false;
      run("second part");
      expect(await telemetry.flush()).toBe(false); // the second part went in; the first did not
      run("next run");
      expect(await telemetry.flush()).toBe(true);
      await telemetry.shutdown();
    } finally {
      server.close();
    }
  }, 15_000);
});

describe("startTelemetry's settings check", () => {
  it("rejects a bad ORBIT_OTEL_CONTENT before anything runs", () => {
    process.env.ORBIT_OTEL_CONTENT = "nope";
    try {
      expect(() => startTelemetry({ enabled: true })).toThrow('ORBIT_OTEL_CONTENT must be true or false, got "nope".');
    } finally {
      delete process.env.ORBIT_OTEL_CONTENT;
    }
  });
});

describe("in an app with its own OpenTelemetry SDK", () => {
  it("leaves the app's SDK alone: no second exporter, no Phoenix link, and the app still traces afterwards", async () => {
    const app = recordSpans();
    const info = vi.spyOn(logger, "info");
    try {
      expect(startTelemetry({ enabled: true })).toBeUndefined();
      expect(info).toHaveBeenCalledWith("An OpenTelemetry SDK is already registered: Orbit's spans go to it.");
      new RunTelemetry("task", (t) => t, { runId: "r", model: "m", provider: "gemini", maxSteps: 1 }).endRun({ success: true, steps: 0 });
      expect(app.one("orbit.run")).toBeDefined();
      trace.getTracer("app").startSpan("the app's own").end();
      expect(app.one("the app's own")).toBeDefined();
    } finally {
      await app.stop();
    }
  });
});

describe("with tracing off", () => {
  // A fresh process each: this one has the SDK loaded by the tests above.
  // The run fails before a browser opens (a {{secret}} that isn't set), but
  // after the point where Agent.run decides whether to trace.
  const root = path.join(__dirname, "../..");
  const loadedBy = (env: Record<string, string>) => {
    const script = `
      require("ts-node").register({ transpileOnly: true });
      const { Agent, startTelemetry } = require("./src/index");
      startTelemetry();
      const llm = { name: "never called", chat: async () => { throw new Error("no model call expected"); } };
      new Agent({ llm, headless: true }).run("Type {{secret:ORBIT_TEST_UNSET_SECRET}}").then((result) => {
        if (result.success) throw new Error("the run should fail on the missing secret");
        console.log("RESULT " + JSON.stringify({
          otel: Object.keys(require.cache).filter((f) => /@opentelemetry|@arizeai/.test(f)).length,
          runTelemetry: Object.keys(require.cache).some((f) => /RunTelemetry/.test(f)),
          traced: result.traceId !== undefined,
        }));
      });`;
    const out = execFileSync(process.execPath, ["-e", script], { cwd: root, env: { ...process.env, ...env } }).toString();
    return JSON.parse(out.split("\n").find((line) => line.startsWith("RESULT "))!.slice("RESULT ".length));
  };

  it("loads no OpenTelemetry code, through the library, the CLI's setup and a whole run", () => {
    expect(loadedBy({ ORBIT_OTEL: "", PHOENIX_COLLECTOR_ENDPOINT: "http://127.0.0.1:9" }))
      .toEqual({ otel: 0, runTelemetry: false, traced: false });
  }, 60_000);

  it("(the same run with tracing on does load it, so the check above can fail)", () => {
    const on = loadedBy({ ORBIT_OTEL: "true", PHOENIX_COLLECTOR_ENDPOINT: "http://127.0.0.1:9" });
    expect(on.otel).toBeGreaterThan(0);
    expect(on).toMatchObject({ runTelemetry: true, traced: true });
  }, 60_000);
});
