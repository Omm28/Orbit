// ──────────────────────────────────────────────────
//  Records OpenTelemetry spans in memory, for tests: registers a real SDK
//  (the same NodeTracerProvider the CLI uses), with an exporter that keeps
//  every finished span instead of sending it.
// ──────────────────────────────────────────────────

import { context, propagation, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, NodeTracerProvider, ReadableSpan, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";

export interface SpanRecorder {
  spans(): ReadableSpan[];
  /** The one finished span with this name; throws when there is none or more than one. */
  one(name: string): ReadableSpan;
  stop(): Promise<void>;
}

export function recordSpans(): SpanRecorder {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  provider.register();
  return {
    spans: () => exporter.getFinishedSpans(),
    one(name) {
      const found = exporter.getFinishedSpans().filter((s) => s.name === name);
      if (found.length !== 1) throw new Error(`Expected one span named "${name}", found ${found.length}: ${exporter.getFinishedSpans().map((s) => s.name).join(", ")}`);
      return found[0];
    },
    async stop() {
      await provider.shutdown();
      trace.disable();
      context.disable();
      propagation.disable();
    },
  };
}

/** Everything a span carries that could leave the process, as one string. */
export function everything(spans: ReadableSpan[]): string {
  return JSON.stringify(spans.map((s) => ({
    name:       s.name,
    attributes: s.attributes,
    events:     s.events.map((e) => ({ name: e.name, attributes: e.attributes })),
    status:     s.status,
    links:      s.links,
    resource:   s.resource.attributes,
  })));
}

export const parentOf = (span: ReadableSpan): string | undefined => span.parentSpanContext?.spanId;
export const idOfSpan = (span: ReadableSpan): string => span.spanContext().spanId;
export const kindOf = (span: ReadableSpan): unknown => span.attributes["openinference.span.kind"];
