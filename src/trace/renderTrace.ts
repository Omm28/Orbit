// ──────────────────────────────────────────────────
//  Orbit – Trace viewer
//  Renders a RunTrace as one HTML file with no external resources.
//  Pure: the caller decides how screenshots are turned into image URLs.
// ──────────────────────────────────────────────────

import type { RunTrace, TraceAction } from "./Trace";

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const OUTCOME_LABEL: Record<TraceAction["outcome"], string> = {
  ok:       "done",
  failed:   "failed",
  blocked:  "blocked",
  approved: "approved by user",
  finish:   "finish",
};

function describeAction(a: TraceAction["action"]): string {
  const { action, ...rest } = a as Record<string, unknown> & { action: string };
  const args = Object.entries(rest)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v) : JSON.stringify(v)}`)
    .join("  ");
  return args ? `${action}  ${args}` : action;
}

export function renderTraceHtml(trace: RunTrace, imageUrl: (file: string) => string | undefined = () => undefined): string {
  const status = trace.success ? "Succeeded" : trace.violation ? "Blocked by a guardrail" : trace.endedAt ? "Failed" : "Did not finish";
  const statusClass = trace.success ? "ok" : trace.violation ? "blocked" : "failed";
  const duration = trace.endedAt ? ((Date.parse(trace.endedAt) - Date.parse(trace.startedAt)) / 1000).toFixed(1) + " s" : "–";
  const actionCount = trace.steps.reduce((n, s) => n + s.actions.length, 0);

  const summaryRows: [string, string][] = [
    ["Result", `<span class="badge ${statusClass}">${status}</span>`],
    ["Steps / actions", `${trace.steps.filter((s) => s.step > 0).length} / ${actionCount}`],
    ["Duration", duration],
  ];
  if (trace.answer !== undefined) summaryRows.push(["Answer", escapeHtml(trace.answer)]);
  if (trace.data !== undefined) summaryRows.push(["Data", `<pre>${escapeHtml(JSON.stringify(trace.data, null, 2))}</pre>`]);
  if (trace.violation) summaryRows.push(["Guardrail", `${escapeHtml(trace.violation.stage)}: ${escapeHtml(trace.violation.message)}`]);
  if (trace.error && !trace.violation) summaryRows.push(["Error", escapeHtml(trace.error)]);
  if (trace.metrics) {
    const m = trace.metrics as Record<string, unknown>;
    if (m.totalTokens !== undefined) summaryRows.push(["Tokens", `${m.totalTokens}${m.tokensEstimated ? " (partly estimated)" : ""}`]);
    if (m.estimatedCostUsd !== undefined) summaryRows.push(["Cost", escapeHtml(String(m.estimatedCostUsd))]);
  }

  const steps = trace.steps.map((s) => {
    const plan = s.subtasks.length
      ? `<ul class="plan">${s.subtasks.map((t) => `<li class="${t.status}">${escapeHtml(t.title)}</li>`).join("")}</ul>`
      : "";
    const notes = s.notes.map((n) => `<div class="note">${escapeHtml(n)}</div>`).join("");
    const actions = s.actions.map((a) => {
      const img = a.screenshot ? imageUrl(a.screenshot) : undefined;
      return `<div class="action ${a.outcome}">
        <div><span class="badge ${a.outcome}">${OUTCOME_LABEL[a.outcome]}</span> <code>${escapeHtml(describeAction(a.action))}</code></div>
        ${a.guardrail ? `<div class="detail">Guardrail (${escapeHtml(a.guardrail.stage)}): ${escapeHtml(a.guardrail.message)}</div>` : ""}
        ${a.error ? `<div class="detail">${escapeHtml(a.error)}</div>` : ""}
        ${a.url ? `<div class="url">→ ${escapeHtml(a.url)}</div>` : ""}
        ${img ? `<details><summary>Screenshot</summary><img src="${img}" alt="Screenshot after the action"></details>` : ""}
      </div>`;
    }).join("");
    const heading = s.step > 0 ? `Step ${s.step}` : "Before the first step";
    return `<section class="step">
      <h2>${heading}</h2>
      ${s.url ? `<div class="url">${escapeHtml(s.title || "(untitled)")} · ${escapeHtml(s.url)} · ${s.elementCount} elements</div>` : ""}
      ${plan}${notes}${actions || (notes ? "" : `<div class="note">No actions.</div>`)}
    </section>`;
  }).join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Orbit trace: ${escapeHtml(trace.task.substring(0, 80))}</title>
<style>
  :root { color-scheme: light dark; --fg:#1d1d1f; --muted:#6e6e73; --line:#d2d2d7; --bg:#fff; --card:#f5f5f7;
          --ok:#1a7f37; --failed:#cf222e; --blocked:#9a6700; --approved:#0969da; }
  @media (prefers-color-scheme: dark) { :root { --fg:#f5f5f7; --muted:#a1a1a6; --line:#3a3a3c; --bg:#111; --card:#1c1c1e; } }
  body { font: 14px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); max-width: 920px; margin: 32px auto; padding: 0 16px; }
  h1 { font-size: 20px; margin: 0 0 4px; } h2 { font-size: 15px; margin: 0 0 6px; }
  .task { color: var(--muted); margin-bottom: 16px; }
  table { border-collapse: collapse; margin-bottom: 24px; } td { padding: 4px 16px 4px 0; vertical-align: top; } td:first-child { color: var(--muted); }
  .step { border-left: 2px solid var(--line); padding: 4px 0 12px 16px; margin-bottom: 8px; }
  .url { color: var(--muted); font-size: 12px; word-break: break-all; }
  .plan { margin: 6px 0; padding-left: 20px; color: var(--muted); } .plan .done { text-decoration: line-through; } .plan .in_progress { color: var(--fg); font-weight: 600; }
  .action { background: var(--card); border-radius: 8px; padding: 8px 10px; margin: 6px 0; }
  .action.blocked { outline: 1px solid var(--blocked); } .action.failed { outline: 1px solid var(--failed); }
  .detail { font-size: 13px; margin-top: 4px; } .note { font-size: 13px; color: var(--muted); font-style: italic; margin: 4px 0; }
  code, pre { font: 12px ui-monospace, monospace; } pre { margin: 0; white-space: pre-wrap; }
  .badge { display: inline-block; font-size: 11px; font-weight: 600; padding: 1px 7px; border-radius: 10px; color: #fff; background: var(--muted); }
  .badge.ok, .badge.finish { background: var(--ok); } .badge.failed { background: var(--failed); } .badge.blocked { background: var(--blocked); } .badge.approved { background: var(--approved); }
  img { max-width: 100%; border: 1px solid var(--line); border-radius: 6px; margin-top: 6px; }
  summary { cursor: pointer; font-size: 12px; color: var(--muted); margin-top: 4px; }
</style>
</head>
<body>
<h1>Orbit run trace</h1>
<div class="task">${escapeHtml(trace.task)} · started ${escapeHtml(trace.startedAt.replace("T", " ").substring(0, 19))} UTC</div>
<table>${summaryRows.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join("")}</table>
${steps}
</body>
</html>
`;
}
