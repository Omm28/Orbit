// ──────────────────────────────────────────────────
//  Orbit – Library entry point
//
//    import { Agent } from "orbit";
//    const result = await new Agent({ headless: true }).run("Find the price of …");
//
//  The command-line interface lives in cli.ts.
// ──────────────────────────────────────────────────

export { Agent } from "./agent/Agent";
export type { AgentOptions, RunOptions, AgentRunResult } from "./agent/Agent";
export { DEFAULT_POLICY, loadPolicy, SafetyPolicySchema } from "./agent/Policy";
export type { SafetyPolicy } from "./agent/Policy";
export { SafetyViolation, isSafetyViolation } from "./agent/SafetyViolation";
export { FallbackClient, createClient } from "./llm/FallbackClient";
export type { LLMClient, LLMReply, TokenUsage } from "./llm/LLMClient";
export type { AgentAction, ChatMessage, PageSnapshot } from "./types";
export type { RunTrace } from "./trace/Trace";
export type { MetricsSummary } from "./utils/metrics";
export { startTelemetry, telemetryConfig } from "./telemetry/setup";
export type { Telemetry, TelemetryConfig } from "./telemetry/setup";
export { setOutputMode } from "./utils/logger";
export type { OutputMode } from "./utils/logger";
