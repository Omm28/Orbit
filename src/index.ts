// ──────────────────────────────────────────────────
//  Orbit – Library entry point
//
//    import { Agent } from "orbit";
//    const result = await new Agent({ headless: true }).run("Find the price of …");
//
//  The command-line interface lives in cli.ts.
// ──────────────────────────────────────────────────

export { Agent } from "./agent/Agent";
export { summarizeResult } from "./agent/Agent";
export type { AgentOptions, RunOptions, AgentRunResult } from "./agent/Agent";
export type { BrowserOptions } from "./browser/Browser";
export { DEFAULT_POLICY, loadPolicy, SafetyPolicySchema } from "./agent/Policy";
export type { SafetyPolicy } from "./agent/Policy";
export { SafetyViolation, isSafetyViolation } from "./agent/SafetyViolation";
export type { SafetyStage } from "./agent/SafetyViolation";
// The guards without the agent: a guarded Chromium for something else to drive,
// or the parts, to put on a Playwright browser of your own.
export { openGuardedBrowser } from "./guard/GuardedBrowser";
export type { GuardedBrowser } from "./guard/GuardedBrowser";
export { RequestGuard } from "./guard/RequestGuard";
export type { HeldRequest, SentRequest } from "./guard/RequestGuard";
export type { EffectKind } from "./guard/effects";
export { NavigationGuard } from "./browser/NavigationGuard";
export type { BlockedNavigation } from "./browser/NavigationGuard";
export { Guardrails } from "./agent/Guardrails";
export { createGuardServer } from "./guard/guardServer";
export { createOrbitMcpServer } from "./mcp/server";
export { FallbackClient, createClient } from "./llm/FallbackClient";
export type { ChatOptions, LLMClient, LLMReply, TokenUsage } from "./llm/LLMClient";
export { AgentActionSchema } from "./types";
export type { AgentAction, ChatImage, ChatMessage, PageElement, PageSnapshot } from "./types";
export type { RunTrace, TraceStep } from "./trace/Trace";
export type { MetricsSummary } from "./utils/metrics";
export { startTelemetry, telemetryConfig } from "./telemetry/setup";
export type { Telemetry, TelemetryConfig } from "./telemetry/setup";
export { setOutputMode } from "./utils/logger";
export type { OutputMode } from "./utils/logger";
