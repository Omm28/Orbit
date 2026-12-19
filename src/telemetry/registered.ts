// ──────────────────────────────────────────────────
//  Orbit – Is anyone collecting spans?
//  Loading @opentelemetry/api costs about 60 ms. A run with no OpenTelemetry
//  SDK registered (most runs) has nothing to send spans to, so the agent
//  loads its tracing only when one is. The API keeps its registry on a
//  global symbol; reading that needs no import.
// ──────────────────────────────────────────────────

/** The key @opentelemetry/api 1.x registers its globals under. */
const API_REGISTRY = Symbol.for("opentelemetry.js.api.1");

/** Whether a tracer provider is registered in this process: Orbit's own (startTelemetry) or the app's. */
export function tracerRegistered(): boolean {
  const registry = (globalThis as Record<symbol, { trace?: unknown } | undefined>)[API_REGISTRY];
  return registry?.trace !== undefined;
}
