// ──────────────────────────────────────────────────
//  Orbit – Run trace
//  Records what happened in a run (pages seen, the model's plan, each
//  action and what the guardrails decided) and writes it as JSON plus a
//  self-contained HTML viewer with the screenshots embedded.
// ──────────────────────────────────────────────────

import fs from "fs";
import path from "path";
import { AgentAction, PageSnapshot, Subtask } from "../types";
import { renderTraceHtml } from "./renderTrace";

export type ActionOutcome = "ok" | "failed" | "blocked" | "approved" | "finish";

export interface TraceAction {
  action:      AgentAction;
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
      subtasks:     [],
      actions:      [],
      notes:        [],
    });
  }

  plan(subtasks: Subtask[]): void {
    if (this.current) this.current.subtasks = subtasks.map((s) => ({ ...s }));
  }

  action(entry: TraceAction): void {
    this.current?.actions.push(entry);
  }

  /** Something worth knowing that is not an action: a retry, a rollback, a model error. */
  note(text: string): void {
    if (this.current) this.current.notes.push(text);
    else this.trace.steps.push({ step: 0, startedAt: this.now().toISOString(), url: "", title: "", elementCount: 0, subtasks: [], actions: [], notes: [text] });
  }

  end(result: Pick<RunTrace, "success" | "answer" | "data" | "error" | "violation" | "metrics">): void {
    Object.assign(this.trace, result, { endedAt: this.now().toISOString() });
  }

  /**
   * Writes trace.json and trace.html into dir/<timestamp>_<task-slug>/ and
   * returns the HTML path. Screenshots are embedded, so the HTML file can be
   * opened or shared on its own.
   */
  write(dir: string): string {
    const slug = this.trace.task.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").substring(0, 40) || "run";
    const stamp = this.trace.startedAt.replace(/[:.]/g, "-");
    const outDir = path.join(dir, `${stamp}_${slug}`);
    fs.mkdirSync(outDir, { recursive: true });

    fs.writeFileSync(path.join(outDir, "trace.json"), JSON.stringify(this.trace, null, 2) + "\n");
    const htmlPath = path.join(outDir, "trace.html");
    fs.writeFileSync(htmlPath, renderTraceHtml(this.trace, embedImage));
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
