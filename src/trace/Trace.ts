// ──────────────────────────────────────────────────
//  Orbit – Run trace
//  Records what happened in a run (pages seen, the model's plan, each
//  action and what the guardrails decided) and writes it as JSON plus a
//  self-contained HTML viewer with the screenshots embedded.
// ──────────────────────────────────────────────────

import type { BlockedNavigation } from "../browser/NavigationGuard";
import type { SentRequest } from "../guard/RequestGuard";
import fs from "fs";
import path from "path";
import { AgentAction, PageSnapshot, Subtask } from "../types";
import { renderTraceHtml } from "./renderTrace";
import { elementLabel } from "../agent/describe";
import { runId } from "../utils/runId";
import { Secrets } from "../agent/secrets";

export type ActionOutcome = "ok" | "failed" | "blocked" | "approved" | "finish";

export interface TraceAction {
  /** The action, with text typed into password fields replaced by dots. */
  action:      AgentAction;
  /** The action in words: click [4] "Buy now". */
  description?: string;
  outcome:     ActionOutcome;
  error?:      string;
  /** Set when a guardrail stopped the action. */
  guardrail?:  { stage: string; message: string };
  screenshot?: string;
  /** Page URL after the action. */
  url?:        string;
}

export interface TraceStep {
  step:          number;
  startedAt:     string;
  url:           string;
  title:         string;
  elementCount:  number;
  /** The numbered elements the model was shown, as [id] tag "label". */
  elements:      string[];
  /** The model's one-sentence reason for this step. */
  thought?:      string;
  subtasks:      Subtask[];
  actions:       TraceAction[];
  /** Recovery, retries and model problems that happened during the step. */
  notes:         string[];
}

export interface RunTrace {
  task:        string;
  startedAt:   string;
  endedAt?:    string;
  success?:    boolean;
  answer?:     string;
  data?:       unknown;
  error?:      string;
  violation?:  { stage: string; message: string };
  /** What the browser sent that could change something, and what was stopped. */
  requests?:   SentRequest[];
  /** Pages the policy kept from loading. */
  blockedNavigations?: BlockedNavigation[];
  steps:       TraceStep[];
  metrics?:    Record<string, unknown>;
}

export class TraceRecorder {
  readonly trace: RunTrace;

  constructor(task: string, private readonly now: () => Date = () => new Date()) {
    this.trace = { task, startedAt: this.now().toISOString(), steps: [] };
  }

  private get current(): TraceStep | undefined {
    return this.trace.steps[this.trace.steps.length - 1];
  }

  startStep(step: number, snapshot: PageSnapshot): void {
    this.trace.steps.push({
      step,
      startedAt:    this.now().toISOString(),
      url:          snapshot.url,
      title:        snapshot.title,
      elementCount: snapshot.elements.length,
      elements:     snapshot.elements.map((e) => `[${e.orbitId}] ${e.tag}${e.type ? `[${e.type}]` : ""} ${JSON.stringify(elementLabel(snapshot, e.orbitId) ?? "")}`),
      subtasks:     [],
      actions:      [],
      notes:        [],
    });
  }

  plan(subtasks: Subtask[], thought?: string): void {
    if (!this.current) return;
    this.current.subtasks = subtasks.map((s) => ({ ...s }));
    this.current.thought = thought;
  }

  action(entry: TraceAction): void {
    this.current?.actions.push(entry);
  }

  /** Something worth knowing that is not an action: a retry, a rollback, a model error. */
  note(text: string): void {
    if (this.current) this.current.notes.push(text);
    else this.trace.steps.push({ step: 0, startedAt: this.now().toISOString(), url: "", title: "", elementCount: 0, elements: [], subtasks: [], actions: [], notes: [text] });
  }

  end(result: Pick<RunTrace, "success" | "answer" | "data" | "error" | "violation" | "metrics" | "requests" | "blockedNavigations">): void {
    Object.assign(this.trace, result, { endedAt: this.now().toISOString() });
  }

  /**
   * Writes trace.json and trace.html into dir/<run id>/ and
   * returns the HTML path. Screenshots are embedded, so the HTML file can be
   * opened or shared on its own.
   */
  write(dir: string, name = runId(this.trace.task, new Date(this.trace.startedAt)), secrets = Secrets.none()): string {
    const outDir = path.join(dir, name);
    fs.mkdirSync(outDir, { recursive: true });

    const trace = secrets.maskDeep(this.trace);
    fs.writeFileSync(path.join(outDir, "trace.json"), JSON.stringify(trace, null, 2) + "\n");
    const htmlPath = path.join(outDir, "trace.html");
    fs.writeFileSync(htmlPath, renderTraceHtml(trace, embedImage));
    return htmlPath;
  }
}

function embedImage(file: string): string | undefined {
  try {
    const mime = file.toLowerCase().endsWith(".jpg") || file.toLowerCase().endsWith(".jpeg") ? "image/jpeg" : "image/png";
    return `data:${mime};base64,${fs.readFileSync(file).toString("base64")}`;
  } catch {
    return undefined;
  }
}
