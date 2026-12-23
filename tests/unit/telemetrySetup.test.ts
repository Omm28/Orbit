import { execFileSync, spawnSync } from "child_process";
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

  it("does not give the Phoenix key to another collector", () => {
    const env = { PHOENIX_API_KEY: "k-123" };
    expect(telemetryConfig({ ...env, OTEL_EXPORTER_OTLP_ENDPOINT: "http://otlp:4318" }).headers).toEqual({});
    expect(telemetryConfig({ ...env, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://otlp:4318/v1/traces" }).headers).toEqual({});
  });

  it("sends the user's own auth header to a collector, not the Phoenix key", async () => {
    const seen: (string | undefined)[] = [];
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => { seen.push(req.headers.authorization); res.writeHead(200).end(); });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = `http://127.0.0.1:${port}`;
    process.env.OTEL_EXPORTER_OTLP_HEADERS = "authorization=Bearer other-collector-token";
    process.env.PHOENIX_API_KEY = "phoenix-key-must-not-leak";
    try {
      const telemetry = startTelemetry({ enabled: true })!;
      const run = new RunTelemetry("task", (t) => t, { runId: "r", model: "m", provider: "gemini", maxSteps: 1 });
      run.endRun({ success: true, steps: 0 });
      await telemetry.flush(run.traceId!);
      await telemetry.shutdown();
    } finally {
      delete process.env.OTEL_EXPORTER_OTLP_HEADERS;
      server.closeAllConnections();
      server.close();
    }
    expect(seen).toContain("Bearer other-collector-token");
    expect(seen.join()).not.toContain("phoenix-key-must-not-leak");
  }, 15_000);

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
    expect(warn.mock.calls[0][0]).toBe(`Can't send OpenTelemetry traces to http://127.0.0.1:${port}/v1/traces ` +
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
      // Said when the batch failed, not left for the end of a server that may run for days.
      expect(warn).toHaveBeenCalledTimes(1);
      await telemetry.shutdown();
    } finally {
      server.closeAllConnections();
      server.close();
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(`Can't send OpenTelemetry traces to http://127.0.0.1:${port}/v1/traces ${said}`);
  }, 15_000);
});

describe("flush(traceId): did this run's trace get there?", () => {
  const run = (task: string) => {
    const t = new RunTelemetry(task, (x) => x, { runId: "r", model: "m", provider: "gemini", maxSteps: 1 });
    t.endRun({ success: true, steps: 0 });
    return t;
  };
  const freePort = async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise((resolve) => probe.close(resolve));
    return port;
  };
  const collector = (answer: () => number = () => 200) => {
    const received: string[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const status = answer();
        if (status === 200) received.push(Buffer.concat(chunks).toString("latin1"));
        res.writeHead(status).end();
      });
    });
    return { server, received };
  };
  // Another trace's id: flushing for it sends whatever is waiting.
  const OTHER = "0".repeat(31) + "1";

  it("no for a run made while Phoenix was down, then yes for the next one once it is up (an MCP server started first)", async () => {
    const port = await freePort();
    process.env.PHOENIX_COLLECTOR_ENDPOINT = `http://127.0.0.1:${port}`;
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const telemetry = startTelemetry({ enabled: true })!;
    expect(await telemetry.reachable).toBe(false);
    const whileDown = run("while down");
    expect(await telemetry.flush(whileDown.traceId!)).toBe(false);

    const { server, received } = collector();
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_100)); // past the once-a-second re-check
      const afterUp = run("after up");
      expect(await telemetry.flush(afterUp.traceId!)).toBe(true);
      expect(received.join("")).toContain("after up");
      expect(await telemetry.traceLine(afterUp.traceId!)).toContain(afterUp.traceId);
      await telemetry.shutdown();
    } finally {
      server.close();
    }
  }, 15_000);

  it("warns once per kind of problem: down at the start, then a bad key once Phoenix is up", async () => {
    const port = await freePort();
    process.env.PHOENIX_COLLECTOR_ENDPOINT = `http://127.0.0.1:${port}`;
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const telemetry = startTelemetry({ enabled: true })!;
    expect(await telemetry.reachable).toBe(false);
    expect(await telemetry.flush(run("while down").traceId!)).toBe(false);
    expect(await telemetry.flush(run("still down").traceId!)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/Is Phoenix running\?/);

    const { server } = collector(() => 401);
    await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    try {
      await new Promise((resolve) => setTimeout(resolve, 1_100)); // past the once-a-second re-check
      expect(await telemetry.flush(run("bad key").traceId!)).toBe(false);
      expect(await telemetry.flush(run("bad key again").traceId!)).toBe(false);
      await telemetry.shutdown();
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[1][0]).toMatch(/\(Unauthorized\)\. Check PHOENIX_API_KEY\.$/);
    } finally {
      server.close();
    }
  }, 15_000);

  it("no when part of the trace was refused; another run's refusal does not count against it", async () => {
    let status = 400;
    const { server } = collector(() => status);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.PHOENIX_COLLECTOR_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const telemetry = startTelemetry({ enabled: true })!;
    try {
      // A run whose first step goes out (refused) before the rest (accepted).
      const split = new RunTelemetry("split", (x) => x, { runId: "r", model: "m", provider: "gemini", maxSteps: 1 });
      split.startStep(1);
      split.endStep("ok");
      const refused = run("refused whole");
      await telemetry.flush(OTHER);
      status = 200;
      split.endRun({ success: true, steps: 1 });
      expect(await telemetry.flush(split.traceId!)).toBe(false);
      // Refused earlier, asked about only now: still no.
      expect(await telemetry.flush(refused.traceId!)).toBe(false);
      const next = run("next");
      expect(await telemetry.flush(next.traceId!)).toBe(true);
      await telemetry.shutdown();
    } finally {
      server.close();
    }
  }, 15_000);

  it("notices Phoenix stopping mid-life: says to start it, and drops later spans without retrying", async () => {
    const { server } = collector();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    process.env.PHOENIX_COLLECTOR_ENDPOINT = `http://127.0.0.1:${port}`;
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const telemetry = startTelemetry({ enabled: true })!;
    const before = run("before");
    expect(await telemetry.flush(before.traceId!)).toBe(true);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));

    const during = run("while stopped");
    expect(await telemetry.flush(during.traceId!)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/ECONNREFUSED.*\)\. Is Phoenix running\? Start it with: phoenix serve$/);
    // Known to be down now: the next run's spans are dropped at once.
    const started = Date.now();
    const later = run("later");
    expect(await telemetry.flush(later.traceId!)).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
    await telemetry.shutdown();
  }, 20_000);

  it("does not hold up the exit when nothing is listening, however long the run", () => {
    // A fresh process, timed to its exit: the exporter's retry timers used to keep it alive for seconds.
    const root = path.join(__dirname, "../..");
    const script = `
      require("ts-node").register({ transpileOnly: true });
      const { startTelemetry } = require("./src/telemetry/setup");
      const { RunTelemetry } = require("./src/telemetry/RunTelemetry");
      const telemetry = startTelemetry({ enabled: true });
      const t = new RunTelemetry("t", (x) => x, { runId: "r", model: "m", provider: "gemini", maxSteps: 3 });
      let step = 0;
      const timer = setInterval(() => {
        // Three steps, a second apart: each batch goes out while nothing listens.
        if (++step <= 3) { t.startStep(step); t.endStep("ok"); return; }
        clearInterval(timer);
        t.endRun({ success: true, steps: 3 });
        telemetry.shutdown().then(() => { globalThis.shutdownAt = Date.now(); console.log("SHUTDOWN " + Date.now()); });
      }, 1000);`;
    const port = 9; // discard: nothing listens
    const started = Date.now();
    const out = execFileSync(process.execPath, ["-e", script], {
      cwd: root, env: { ...process.env, PHOENIX_COLLECTOR_ENDPOINT: `http://127.0.0.1:${port}`, ORBIT_OTEL: "" },
    }).toString();
    const exitedAt = Date.now();
    const shutdownAt = Number(out.split("\n").find((l) => l.startsWith("SHUTDOWN "))!.slice("SHUTDOWN ".length));
    expect(shutdownAt - started).toBeLessThan(12_000);
    // Nothing left running once shutdown() is done.
    expect(exitedAt - shutdownAt).toBeLessThan(1_000);
  }, 30_000);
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

  it.each([
    ["PHOENIX_COLLECTOR_ENDPOINT", "htp//x"],
    ["PHOENIX_COLLECTOR_ENDPOINT", "localhost:6006"],
    ["PHOENIX_COLLECTOR_ENDPOINT", "http://exa mple"],
    ["OTEL_EXPORTER_OTLP_ENDPOINT", "ftp://collector:4318"],
    ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "collector/v1/traces"],
  ])("rejects %s=%s before anything runs, instead of blaming Phoenix and crashing", (name, value) => {
    process.env[name] = value;
    try {
      expect(() => startTelemetry({ enabled: true })).toThrow(`${name} must be an http(s) URL such as http://localhost:6006, got "${value}".`);
    } finally {
      delete process.env[name];
    }
  });

  it("checks only the setting that is used: the first one set", () => {
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = "http://127.0.0.1:9/v1/traces";
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "junk";
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      return startTelemetry({ enabled: true })!.shutdown();
    } finally {
      delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    }
  });

  it("never prints a user name or password written into the collector URL", async () => {
    process.env.PHOENIX_COLLECTOR_ENDPOINT = "http://user:s3cret-pw@127.0.0.1:9/";
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    try {
      const telemetry = startTelemetry({ enabled: true })!;
      await telemetry.reachable;
      const said = JSON.stringify([warn.mock.calls, info.mock.calls, telemetry.traceUrl("0af7651916cd43dd8448eb211c80319c")]);
      expect(said).not.toContain("s3cret");
      expect(said).not.toContain("user@");
      expect(telemetry.traceUrl("0af7651916cd43dd8448eb211c80319c")).toBe("http://127.0.0.1:9/redirects/traces/0af7651916cd43dd8448eb211c80319c");
      await telemetry.shutdown();
    } finally {
      delete process.env.PHOENIX_COLLECTOR_ENDPOINT;
    }
  });

  // .invalid never resolves: no test reaches the internet.
  it.each(["http://localhost:6006", "https://phoenix.example.invalid/s/me", "http://127.0.0.1:4318/"])("accepts %s", async (value) => {
    process.env.PHOENIX_COLLECTOR_ENDPOINT = value;
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const telemetry = startTelemetry({ enabled: true });
      expect(telemetry).toBeDefined();
      await telemetry!.shutdown();
    } finally {
      delete process.env.PHOENIX_COLLECTOR_ENDPOINT;
    }
  });
});

describe("in an app with its own OpenTelemetry SDK", () => {
  it("leaves the app's SDK alone: no second exporter, no Phoenix link, and the app still traces afterwards", async () => {
    const app = recordSpans();
    const info = vi.spyOn(logger, "info");
    // Orbit doesn't send anything itself, so its collector settings don't matter.
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "collector:4318";
    try {
      expect(startTelemetry({ enabled: true })).toBeUndefined();
      expect(info).toHaveBeenCalledWith("An OpenTelemetry SDK is already registered: Orbit's spans go to it.");
      new RunTelemetry("task", (t) => t, { runId: "r", model: "m", provider: "gemini", maxSteps: 1 }).endRun({ success: true, steps: 0 });
      expect(app.one("orbit.run")).toBeDefined();
      trace.getTracer("app").startSpan("the app's own").end();
      expect(app.one("the app's own")).toBeDefined();
    } finally {
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      await app.stop();
    }
  });
});

describe("a malformed collector URL, as the CLI and the MCP server meet it", () => {
  const root = path.join(__dirname, "../..");
  const start = (file: string, args: string[]) => spawnSync(process.execPath, ["-r", "ts-node/register/transpile-only", path.join(root, file), ...args], {
    cwd: root, input: "", encoding: "utf8", timeout: 60_000,
    env: { ...process.env, ORBIT_OTEL: "true", PHOENIX_COLLECTOR_ENDPOINT: "localhost:6006", LLM_PROVIDER: "ollama", LLM_BACKUP_PROVIDER: "" },
  });
  const said = 'PHOENIX_COLLECTOR_ENDPOINT must be an http(s) URL such as http://localhost:6006, got "localhost:6006".';

  it("is a usage error for the CLI: exit 2, before the task runs", () => {
    const r = start("src/cli.ts", ["--headless", "say done"]);
    expect(r.stderr).toContain(`orbit: ${said}`);
    expect(r.status).toBe(2);
  });

  it("stops the MCP server at start-up, saying why", () => {
    const r = start("src/mcp/stdio.ts", []);
    expect(r.stderr).toContain(`MCP server failed: ${said}`);
    expect(r.status).toBe(1);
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

  it("loads no OpenTelemetry code, through the library, the CLI's setup and a run that fails before the browser opens", () => {
    expect(loadedBy({ ORBIT_OTEL: "", PHOENIX_COLLECTOR_ENDPOINT: "http://127.0.0.1:9" }))
      .toEqual({ otel: 0, runTelemetry: false, traced: false });
  }, 60_000);

  it("(the same run with tracing on does load it, so the check above can fail)", () => {
    const on = loadedBy({ ORBIT_OTEL: "true", PHOENIX_COLLECTOR_ENDPOINT: "http://127.0.0.1:9" });
    expect(on.otel).toBeGreaterThan(0);
    expect(on).toMatchObject({ runTelemetry: true, traced: true });
  }, 60_000);
});
