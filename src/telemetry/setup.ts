// ──────────────────────────────────────────────────
//  Orbit – Sending traces: the OpenTelemetry SDK
//
//  The CLI, the MCP server and the eval runner call startTelemetry() when
//  ORBIT_OTEL=true (or --otel). It registers an SDK that sends Orbit's spans
//  over OTLP/HTTP, by default to Arize Phoenix on this machine. A library
//  user can call it too, or register their own SDK instead: Orbit's spans
//  go to whichever is registered (see RunTelemetry).
//
//  Where traces go, first match wins:
//    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT   the full URL, as is
//    OTEL_EXPORTER_OTLP_ENDPOINT          + /v1/traces
//    PHOENIX_COLLECTOR_ENDPOINT           + /v1/traces
//    http://localhost:6006/v1/traces      Phoenix's default
//
//  A collector that cannot be reached never fails a run: the spans are
//  dropped and one warning says where they could not go. A quick connection
//  check at the start gives that warning before the run instead of after it,
//  and spares the end of the run the exporter's retries.
// ──────────────────────────────────────────────────

import net from "net";
import type { ExportResult } from "@opentelemetry/core";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-node";
import { envFlag } from "../utils/env";
import { tracerRegistered } from "./registered";
import { logger } from "../utils/logger";

const VERSION: string = require("../../package.json").version;
export const PHOENIX_DEFAULT = "http://localhost:6006";
/** How long one export may take: the exporter's own deadline. */
const FLUSH_TIMEOUT_MS = 5_000;
/** How long flush() and shutdown() wait: a second past that, so the exporter's own result decides. */
const FLUSH_WAIT_MS = FLUSH_TIMEOUT_MS + 1_000;
/** How long the start-up check waits for the collector to accept a connection. */
const CONNECT_TIMEOUT_MS = 1_000;

export interface TelemetryConfig {
  /** The OTLP/HTTP traces URL. */
  endpoint:    string;
  /** Phoenix's web UI, when the endpoint is a Phoenix; undefined for other collectors. */
  phoenixUrl?: string;
  /** The Phoenix project the traces are filed under. */
  project:     string;
  service:     string;
  headers:     Record<string, string>;
}

export interface Telemetry {
  readonly config: TelemetryConfig;
  /** Settles when the start-up connection check is done; true when the collector answered. */
  readonly reachable: Promise<boolean>;
  /** A link that opens this trace in Phoenix, when the collector is a Phoenix. */
  traceUrl(traceId: string): string | undefined;
  /**
   * The line to print after a run: the Phoenix link, or the trace id for
   * another collector. Sends the run's spans first, and is undefined when
   * they did not get there (the warning says why).
   */
  traceLine(traceId: string): Promise<string | undefined>;
  /**
   * Sends the spans finished so far, waiting at most a few seconds. True if
   * every span of this trace that was sent got there. Never throws.
   */
  flush(traceId: string): Promise<boolean>;
  /** Sends the spans still waiting and stops; warns once if any could not be sent. Never throws. */
  shutdown(): Promise<void>;
}

/**
 * What to try, given why the trace could not be sent: `unreachable` when
 * nothing accepted the connection at the start, else the exporter's error.
 */
function hintFor(problem: string, unreachable: boolean, config: TelemetryConfig): string {
  const name = config.phoenixUrl ? "Phoenix" : "The collector";
  if (unreachable || /ECONNREFUSED/.test(problem)) return config.phoenixUrl ? "Is Phoenix running? Start it with: phoenix serve" : "Is the collector running?";
  if (/unauthori[sz]ed|forbidden|\b40[13]\b/i.test(problem)) {
    return config.phoenixUrl ? "Check PHOENIX_API_KEY." : "Check the auth header in OTEL_EXPORTER_OTLP_HEADERS.";
  }
  if (/timed? ?out/i.test(problem)) return `${name} accepted the connection but did not answer in time: is the address the right one?`;
  return `${name} is running but refused the trace: its log says why.`;
}

/** Where traces would go, read from the environment. */
export function telemetryConfig(env: NodeJS.ProcessEnv = process.env): TelemetryConfig {
  const value = (name: string) => env[name]?.trim() || undefined;
  const base = (url: string) => url.replace(/\/+$/, "");
  const traces = value("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT");
  const otlp = value("OTEL_EXPORTER_OTLP_ENDPOINT");
  const phoenix = value("PHOENIX_COLLECTOR_ENDPOINT");

  const endpoint = traces ?? `${base(otlp ?? phoenix ?? PHOENIX_DEFAULT)}/v1/traces`;
  // Only a Phoenix gets a UI link: a generic OTLP endpoint may be anything.
  const phoenixUrl = traces || otlp ? undefined : base(phoenix ?? PHOENIX_DEFAULT);
  const apiKey = value("PHOENIX_API_KEY");
  return {
    endpoint,
    phoenixUrl,
    project: value("PHOENIX_PROJECT_NAME") ?? "orbit",
    service: value("OTEL_SERVICE_NAME") ?? "orbit",
    // The Phoenix key goes only to a Phoenix; another collector's auth is OTEL_EXPORTER_OTLP_HEADERS.
    headers: apiKey && phoenixUrl ? { authorization: `Bearer ${apiKey}` } : {},
  };
}

/**
 * The collector settings must be http(s) URLs with a host. "localhost:6006"
 * (no scheme) would otherwise be tried on port 80, and "htp//x" would make
 * the exporter throw after the connection check blamed Phoenix.
 */
function checkUrls(env: NodeJS.ProcessEnv = process.env): void {
  // Only the one that is used: the first set, as in telemetryConfig.
  const name = ["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT", "PHOENIX_COLLECTOR_ENDPOINT"].find((n) => env[n]?.trim());
  if (name) {
    const raw = env[name]!.trim();
    let url: URL | undefined;
    try { url = new URL(raw); } catch { url = undefined; }
    if (!url || !/^https?:$/.test(url.protocol) || !url.hostname) {
      throw new Error(`${name} must be an http(s) URL such as http://localhost:6006, got "${raw}".`);
    }
  }
}

/** A URL as printed: without a user name or password, which are sent but never shown. */
function shown(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.username && !parsed.password) return url;
    parsed.username = parsed.password = "";
    return parsed.href.replace(/\/$/, url.endsWith("/") ? "/" : "");
  } catch {
    return url;
  }
}

let started: Telemetry | undefined;

/**
 * Registers the OpenTelemetry SDK, when asked: `enabled` (the CLI's --otel),
 * else ORBIT_OTEL. Returns undefined when tracing is off, OTEL_SDK_DISABLED
 * is set, or the app has registered its own SDK (Orbit's spans then go to
 * that one, and it is left alone). Calling it again returns the same instance.
 */
export function startTelemetry(options: { enabled?: boolean } = {}): Telemetry | undefined {
  if (started) return started;
  if (!(options.enabled ?? envFlag("ORBIT_OTEL", false))) return undefined;
  if (process.env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true") return undefined;
  // Bad values are usage errors here, before the run, not a crash or a wrong hint later.
  envFlag("ORBIT_OTEL_CONTENT", true);
  if (tracerRegistered()) {
    logger.info("An OpenTelemetry SDK is already registered: Orbit's spans go to it.");
    return undefined;
  }
  checkUrls(); // only when Orbit sends the traces itself

  // Loaded only now: the SDK and exporter take about a third of a second to load, which a run
  // without tracing should not pay (see registered.ts).
  const { trace } = require("@opentelemetry/api") as typeof import("@opentelemetry/api");
  const { SEMRESATTRS_PROJECT_NAME } = require("@arizeai/openinference-semantic-conventions") as typeof import("@arizeai/openinference-semantic-conventions");
  const { NodeTracerProvider, BatchSpanProcessor } = require("@opentelemetry/sdk-trace-node") as typeof import("@opentelemetry/sdk-trace-node");
  const { OTLPTraceExporter } = require("@opentelemetry/exporter-trace-otlp-proto") as typeof import("@opentelemetry/exporter-trace-otlp-proto");
  const { resourceFromAttributes } = require("@opentelemetry/resources") as typeof import("@opentelemetry/resources");
  const { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } = require("@opentelemetry/semantic-conventions") as typeof import("@opentelemetry/semantic-conventions");

  const config = telemetryConfig();

  // Said when a problem is found (at the start, or when a batch fails), once
  // per kind: a collector that flaps warns once, but a server that started
  // before Phoenix still hears about a bad key once Phoenix is up.
  const warned = new Set<string>();
  const warn = (problem: string, unreachable = false) => {
    const hint = hintFor(problem, unreachable, config);
    if (warned.has(hint)) return;
    warned.add(hint);
    logger.warn(`Can't send OpenTelemetry traces to ${shown(config.endpoint)} (${problem}). ${hint}`);
  };

  // Is anything listening? Checked at the start, then, while nothing is,
  // again before sending, once a second at most: a long-running process (the
  // MCP server) may start before Phoenix does, or Phoenix may stop. While
  // nothing listens, spans are dropped at once instead of retried, which
  // would hold up the exit by seconds.
  let down: Promise<string | undefined> = canConnect(config.endpoint);
  let checkedAt = Date.now();
  const reachable = down.then((problem) => {
    if (problem) warn(problem, true);
    return !problem;
  });
  const downNow = async (): Promise<string | undefined> => {
    if ((await down) && Date.now() - checkedAt >= CONNECT_TIMEOUT_MS) {
      checkedAt = Date.now();
      down = canConnect(config.endpoint);
    }
    return down;
  };
  const wentDown = (problem: string) => {
    down = Promise.resolve(problem);
    checkedAt = Date.now();
    warn(problem, true);
  };

  const exporter = new ReportingExporter(
    new OTLPTraceExporter({ url: config.endpoint, headers: config.headers, timeoutMillis: FLUSH_TIMEOUT_MS }), downNow, wentDown, warn);
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]:       config.service,
      [ATTR_SERVICE_VERSION]:    VERSION,
      [SEMRESATTRS_PROJECT_NAME]: config.project,
    }),
    // Sent every second, so a run that is killed halfway still shows the steps it finished.
    spanProcessors: [new BatchSpanProcessor(exporter, { scheduledDelayMillis: 1_000 })],
  });
  provider.register();
  logger.info(`Sending OpenTelemetry traces to ${shown(config.endpoint)} (project "${config.project}").`);

  const telemetry: Telemetry = {
    config,
    reachable,
    traceUrl: (traceId) => config.phoenixUrl && `${shown(config.phoenixUrl)}/redirects/traces/${traceId}`,
    async traceLine(traceId) {
      if (!(await telemetry.flush(traceId))) return undefined;
      const link = telemetry.traceUrl(traceId);
      return link ? `Phoenix  ${link}` : `OTel     trace ${traceId}`;
    },
    async flush(traceId) {
      if (started !== telemetry) return false;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), FLUSH_WAIT_MS); });
      try {
        if (await Promise.race([provider.forceFlush().then(() => "done" as const), timeout]) === "timeout") {
          exporter.failure ??= "Request timed out";
          return false;
        }
        // This trace's own batches: another run's failure (one made while
        // Phoenix was down, say) says nothing about this one. And not while
        // nothing is listening, whatever was or wasn't sent.
        return !exporter.failedTraces.has(traceId) && !(await downNow());
      } catch {
        return false; // the exporter recorded why; shutdown() reports it
      } finally {
        clearTimeout(timer);
        exporter.failedTraces.delete(traceId);
      }
    },
    async shutdown() {
      if (started !== telemetry) return;
      started = undefined;
      // Nothing answered at the start, or sending already failed: don't sit
      // through the exporter's retries.
      const wait = !(await downNow()) && !exporter.failure ? FLUSH_WAIT_MS : CONNECT_TIMEOUT_MS;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), wait); });
      try {
        const result = await Promise.race([provider.shutdown().then(() => "done" as const), timeout]);
        // A failed batch has warned already; these are the ones only shutdown sees.
        if (result === "timeout") warn("Request timed out");
      } catch (err) {
        // The provider passes on a failed batch's error, already warned about.
        if (!exporter.failure) warn(err instanceof Error ? err.message : String(err));
      } finally {
        clearTimeout(timer);
        // Back to the no-op provider, so a later startTelemetry() can register again.
        trace.disable();
      }
    },
  };
  started = telemetry;
  return telemetry;
}

/** Whether something accepts connections at the URL's host and port: undefined if so, else what went wrong. */
function canConnect(url: string): Promise<string | undefined> {
  let host: string, port: number;
  try {
    const parsed = new URL(url);
    host = parsed.hostname.replace(/^\[|\]$/g, "");
    port = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
  } catch {
    return Promise.resolve("not a valid URL");
  }
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (problem?: string) => { socket.destroy(); resolve(problem); };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => done(`no answer from ${host}:${port}`));
    socket.once("connect", () => done());
    socket.once("error", (err: NodeJS.ErrnoException) => done(err.code === "ECONNREFUSED" ? `nothing is listening on ${host}:${port}` : err.message));
  });
}

/** At most this many failed trace ids are remembered (a server that runs for weeks). */
const MAX_FAILED_TRACES = 1_000;

/**
 * Passes spans on; drops them at once while nothing is listening; remembers
 * the first failure, for the one warning, and which traces lost spans.
 */
class ReportingExporter implements SpanExporter {
  failure?: string;
  /** Traces with a batch that did not get there, until flush() asks about them. */
  readonly failedTraces = new Set<string>();

  constructor(
    private readonly inner: SpanExporter,
    /** What is wrong with the collector's address now; undefined when something listens. */
    private readonly downNow: () => Promise<string | undefined>,
    private readonly wentDown: (problem: string) => void,
    /** Told of every failure as it happens, not only at shutdown; unreachable when nothing listened. */
    private readonly onFailure: (problem: string, unreachable: boolean) => void,
  ) {}

  export(spans: ReadableSpan[], done: (result: ExportResult) => void): void {
    const { ExportResultCode } = require("@opentelemetry/core") as typeof import("@opentelemetry/core");
    const failed = (problem: string, unreachable: boolean) => {
      this.failure ??= problem;
      this.onFailure(problem, unreachable);
      for (const span of spans) this.failedTraces.add(span.spanContext().traceId);
      for (const id of this.failedTraces) {
        if (this.failedTraces.size <= MAX_FAILED_TRACES) break;
        this.failedTraces.delete(id);
      }
    };
    void this.downNow().then((problem) => {
      if (problem) {
        failed(problem, true);
        return done({ code: ExportResultCode.FAILED, error: new Error(problem) });
      }
      this.inner.export(spans, (result) => {
        if (result.code !== ExportResultCode.SUCCESS) {
          const problem = result.error?.message ?? "export failed";
          failed(problem, false);
          if (/ECONNREFUSED/.test(problem)) this.wentDown(problem);
        }
        done(result);
      });
    });
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}
