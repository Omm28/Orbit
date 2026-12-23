// ──────────────────────────────────────────────────
//  Orbit – Shared types
// ──────────────────────────────────────────────────

import { z } from "zod";

// ── Page snapshot ─────────────────────────────────

export interface PageElement {
  orbitId:    number;        // unique sequential id injected by PageManager
  tag:        string;
  text?:      string;
  value?:     string;
  placeholder?: string;
  ariaLabel?: string;
  id?:        string;
  name?:      string;
  role?:      string;
  href?:      string;
  type?:      string;
  title?:     string;
  /** For checkboxes, radios and their ARIA equivalents: whether it is ticked. */
  checked?:   boolean;
  /**
   * For a field inside a <form>: what the form's submit buttons say, and
   * where it posts, so the guardrails can judge pressing Enter in it.
   */
  formSubmits?: Pick<PageElement, "text" | "value" | "ariaLabel" | "title" | "id" | "name" | "href">[];
  enabled:    boolean;
  x?:         number;
  y?:         number;
  width?:     number;
  height?:    number;
}

// ── Tab metadata ──────────────────────────────────

export interface TabInfo {
  tabId:    number;   // index in context.pages()
  title:    string;
  url:      string;
  isActive: boolean;
}

export interface PageSnapshot {
  url:          string;
  title:        string;
  elements:     PageElement[];
  /** Text in the viewport, sent to the model. */
  textContent?: string;
  /** All rendered text on the page (incl. shadow DOM and same-origin iframes), for the post-action check. */
  pageText?:    string;
  tabs?:        TabInfo[];  // all open tabs in the context
}

// ── Subtask checklist ─────────────────────────────

export type SubtaskStatus = "todo" | "in_progress" | "done";

export interface Subtask {
  title:  string;
  status: SubtaskStatus;
}

// ── Session memory (maintained by Agent across steps) ──

export interface SessionState {
  visitedUrls:      string[];
  stepCount:        number;
  /** JSON Schema the finish "data" must match, when the caller wants structured output. */
  outputSchema?:    object;
}

// ── Combined LLM response (action + updated plan) ──

export interface LLMResponse {
  /** The model's one-sentence reason for this step, if it gave one. */
  thought?:  string;
  subtasks:  Subtask[];
  actions:   AgentAction[];
}

// ── Helper: build the Playwright selector for a given orbitId ──
export function orbitSelector(orbitId: number): string {
  return `[data-orbit-id="${orbitId}"]`;
}

// ── LLM Actions (Zod schemas + inferred types) ────

/** Actions that target a specific element use orbitId */
export const NavigateActionSchema = z.object({
  action: z.literal("navigate"),
  url: z.string().url(),
});

export const ClickActionSchema = z.object({
  action:   z.literal("click"),
  orbitId:  z.number().int().nonnegative(),
});

export const TypeActionSchema = z.object({
  action:   z.literal("type"),
  orbitId:  z.number().int().nonnegative(),
  text:     z.string(),
});

export const PressActionSchema = z.object({
  action:   z.literal("press"),
  orbitId:  z.number().int().nonnegative(),
  key:      z.string().min(1),
});

export const HoverActionSchema = z.object({
  action:   z.literal("hover"),
  orbitId:  z.number().int().nonnegative(),
});

export const ScrollActionSchema = z.object({
  action:     z.literal("scroll"),
  direction:  z.enum(["up", "down", "left", "right"]),
  amount:     z.number().int().positive().default(300), // pixels
});

export const SelectActionSchema = z.object({
  action:   z.literal("select"),
  orbitId:  z.number().int().nonnegative(),
  value:    z.string(),  // the <option> value or label to select
});

export const UploadFileActionSchema = z.object({
  action:   z.literal("uploadFile"),
  orbitId:  z.number().int().nonnegative(),
  filePath: z.string().min(1),  // relative to the policy's uploadDir; anything outside it is refused
});

export const DownloadFileActionSchema = z.object({
  action:   z.literal("downloadFile"),
  orbitId:  z.number().int().nonnegative(),  // element to click to trigger download
});

export const GoBackActionSchema   = z.object({ action: z.literal("goBack")   });
export const GoForwardActionSchema = z.object({ action: z.literal("goForward") });
export const RefreshActionSchema  = z.object({ action: z.literal("refresh")  });

export const SwitchTabActionSchema = z.object({
  action: z.literal("switchTab"),
  tabId:  z.number().int().nonnegative(),
});

export const WaitForElementActionSchema = z.object({
  action:   z.literal("waitForElement"),
  selector: z.string().min(1),   // CSS selector or text= for hard-coded waits
  timeout:  z.number().int().positive().default(10_000).transform((ms) => Math.min(ms, 60_000)),
});

export const WaitForTextActionSchema = z.object({
  action:  z.literal("waitForText"),
  text:    z.string().min(1),
  timeout: z.number().int().positive().default(10_000).transform((ms) => Math.min(ms, 60_000)),
});

export const ReadPageActionSchema = z.object({
  action: z.literal("readPage"),
});

export const FinishActionSchema = z.object({
  action: z.literal("finish"),
  /** The result the user asked for (a value, a summary), if the task has one. */
  answer: z.string().optional(),
  /** Structured result, when the run was given an output schema. */
  data:   z.unknown().optional(),
  reason: z.string().optional(),
});

/** Union of every valid action the LLM may return */
export const AgentActionSchema = z.discriminatedUnion("action", [
  NavigateActionSchema,
  ClickActionSchema,
  TypeActionSchema,
  PressActionSchema,
  HoverActionSchema,
  ScrollActionSchema,
  SelectActionSchema,
  UploadFileActionSchema,
  DownloadFileActionSchema,
  GoBackActionSchema,
  GoForwardActionSchema,
  RefreshActionSchema,
  WaitForElementActionSchema,
  WaitForTextActionSchema,
  ReadPageActionSchema,
  FinishActionSchema,
  SwitchTabActionSchema,
]);

export type NavigateAction        = z.infer<typeof NavigateActionSchema>;
export type ClickAction           = z.infer<typeof ClickActionSchema>;
export type TypeAction            = z.infer<typeof TypeActionSchema>;
export type PressAction           = z.infer<typeof PressActionSchema>;
export type HoverAction           = z.infer<typeof HoverActionSchema>;
export type ScrollAction          = z.infer<typeof ScrollActionSchema>;
export type SelectAction          = z.infer<typeof SelectActionSchema>;
export type UploadFileAction      = z.infer<typeof UploadFileActionSchema>;
export type DownloadFileAction    = z.infer<typeof DownloadFileActionSchema>;
export type GoBackAction          = z.infer<typeof GoBackActionSchema>;
export type GoForwardAction       = z.infer<typeof GoForwardActionSchema>;
export type RefreshAction         = z.infer<typeof RefreshActionSchema>;
export type WaitForElementAction  = z.infer<typeof WaitForElementActionSchema>;
export type WaitForTextAction     = z.infer<typeof WaitForTextActionSchema>;
export type ReadPageAction        = z.infer<typeof ReadPageActionSchema>;
export type FinishAction          = z.infer<typeof FinishActionSchema>;
export type SwitchTabAction       = z.infer<typeof SwitchTabActionSchema>;
export type AgentAction           = z.infer<typeof AgentActionSchema>;

// ── Message history ───────────────────────────────

export interface ChatImage {
  mimeType: "image/png" | "image/jpeg";
  /** Base64, without a data: prefix. */
  data:     string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
  /** Screenshots for vision-capable models (only sent on user messages). */
  images?: ChatImage[];
}

// ── Step result (returned by Executor) ───────────

export interface StepResult {
  action:          AgentAction;
  screenshotPath?: string;
  snapshot?:       PageSnapshot;
  error?:          string;
  /** Set when a guardrail blocked or flagged the action. */
  violation?:      import("../agent/SafetyViolation").SafetyViolation;
}
