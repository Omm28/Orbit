// ──────────────────────────────────────────────────
//  Orbit – Trace viewer
//  Renders a RunTrace as one HTML file with no external resources.
//  Pure: the caller decides how screenshots are turned into image URLs.
// ──────────────────────────────────────────────────

import type { RunTrace, TraceAction, TraceStep } from "./Trace";
import { formatCost } from "../utils/metrics";

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const OUTCOME_LABEL: Record<TraceAction["outcome"], string> = {
  ok:       "done",
  failed:   "failed",
  blocked:  "blocked",
  approved: "approved",
  finish:   "finish",
};

/** For traces written before actions had a description. */
function fallbackDescription(a: TraceAction["action"]): string {
  const { action, ...rest } = a as Record<string, unknown> & { action: string };
  const args = Object.entries(rest)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join("  ");
  return args ? `${action}  ${args}` : action;
}

/** Where in the action a guardrail stopped it, in words. */
const STAGE: Record<string, string> = {
  "pre-action":  "Stopped before it ran",
  "network":     "Stopped a page load",
  "request":     "Stopped before it was sent",
  "post-action": "Stopped after it ran",
};
const stageText = (stage: string) => STAGE[stage] ?? `Guardrail (${stage})`;

const seconds = (from: string, to?: string) => (to ? ((Date.parse(to) - Date.parse(from)) / 1000).toFixed(1) + " s" : undefined);

/** `final`: the run's last action, whose page is where the run ended. */
function renderAction(a: TraceAction, imageUrl: (file: string) => string | undefined, final: boolean): string {
  const img = a.screenshot ? imageUrl(a.screenshot) : undefined;
  const text = a.description ?? fallbackDescription(a.action);
  return `<div class="action ${a.outcome}${final ? " final" : ""}">
    <div class="action-body">
      <div class="line"><span class="badge ${a.outcome}">${OUTCOME_LABEL[a.outcome]}</span><code>${escapeHtml(text)}</code></div>
      ${a.guardrail ? `<div class="detail guard">${escapeHtml(stageText(a.guardrail.stage))}: ${escapeHtml(a.guardrail.message)}</div>` : ""}
      ${a.error && !a.guardrail ? `<div class="detail">${escapeHtml(a.error)}</div>` : ""}
      ${a.url ? `<div class="url">→ ${escapeHtml(a.url)}</div>` : ""}
    </div>
    ${img ? `<img class="shot" src="${img}" alt="${a.outcome === "blocked" ? "The page when it was stopped" : "The page after this action"}" tabindex="0" title="Click to enlarge">` : ""}
  </div>`;
}

const PLAN_MARK: Record<string, string> = { done: "✓ ", in_progress: "▸ " };
const planKey = (s: TraceStep | undefined) => JSON.stringify(s?.subtasks ?? []);

function renderStep(s: TraceStep, prev: TraceStep | undefined, next: TraceStep | undefined, endedAt: string | undefined, imageUrl: (file: string) => string | undefined): string {
  const took = seconds(s.startedAt, next?.startedAt ?? endedAt);
  // The plan as one line, like the terminal, and only when it changed.
  const plan = s.subtasks.length && planKey(s) !== planKey(prev)
    ? `<div class="plan"><span class="muted">Plan</span> ${s.subtasks.map((t) => `<span class="${t.status}">${PLAN_MARK[t.status] ?? ""}${escapeHtml(t.title)}</span>`).join(" · ")}</div>`
    : "";
  const notes = s.notes.map((n) => `<div class="note">${escapeHtml(n)}</div>`).join("");
  const actions = s.actions.map((a, i) => renderAction(a, imageUrl, !next && i === s.actions.length - 1)).join("");
  const seen = s.elements?.length
    ? `<details class="seen"><summary>What the model saw: ${s.elementCount} numbered elements</summary><pre>${escapeHtml(s.elements.join("\n"))}</pre></details>`
    : "";
  const heading = s.step > 0 ? `Step ${s.step}` : "Before the first step";
  return `<section class="step">
    <div class="step-head"><h2>${heading}</h2>${took ? `<span class="muted">${took}</span>` : ""}</div>
    ${s.url && s.url !== "about:blank" ? `<div class="url">${escapeHtml(s.title || "(untitled)")} · ${escapeHtml(s.url)}</div>` : ""}
    ${s.thought ? `<p class="thought">${escapeHtml(s.thought)}</p>` : ""}
    ${plan}${notes}${actions || (notes ? "" : `<div class="note">No actions.</div>`)}
    ${seen}
  </section>`;
}

export function renderTraceHtml(trace: RunTrace, imageUrl: (file: string) => string | undefined = () => undefined): string {
  const status = trace.success ? "Succeeded" : trace.violation ? "Blocked by a guardrail" : trace.endedAt ? "Failed" : "Did not finish";
  const statusClass = trace.success ? "ok" : trace.violation ? "blocked" : "failed";
  const actionCount = trace.steps.reduce((n, s) => n + s.actions.length, 0);

  const facts: [string, string][] = [
    ["Steps", String(trace.steps.filter((s) => s.step > 0).length)],
    ["Actions", String(actionCount)],
    ["Time", seconds(trace.startedAt, trace.endedAt) ?? "–"],
  ];
  if (trace.metrics) {
    const m = trace.metrics as Record<string, unknown>;
    // Without counts from the provider, tokens are estimated from the prompt's length; say so.
    // A free estimate (a scripted model) says nothing, so it is left out.
    const freeEstimate = m.tokensEstimated && m.costUsd === 0;
    if (m.totalTokens !== undefined && !freeEstimate) facts.push([m.tokensEstimated ? "Tokens (estimated)" : "Tokens", `${m.tokensEstimated ? "~" : ""}${Number(m.totalTokens).toLocaleString("en-US")}`]);
    if (typeof m.costUsd === "number") facts.push(["Cost", formatCost(m.costUsd, !!m.tokensEstimated)]);
  }

  const outcome: string[] = [];
  if (trace.answer !== undefined) outcome.push(`<div class="result"><span class="muted">Answer</span><div>${escapeHtml(trace.answer)}</div></div>`);
  if (trace.data !== undefined) outcome.push(`<div class="result"><span class="muted">Data</span><pre>${escapeHtml(JSON.stringify(trace.data, null, 2))}</pre></div>`);
  if (trace.violation) outcome.push(`<div class="result guard"><span class="muted">${escapeHtml(stageText(trace.violation.stage))}</span><div>${escapeHtml(trace.violation.message)}</div></div>`);
  if (trace.error && !trace.violation) outcome.push(`<div class="result failed"><span class="muted">Error</span><div>${escapeHtml(trace.error)}</div></div>`);

  if (trace.requests?.length) outcome.push(`<div class="result"><span class="muted">What the browser sent that could change something</span>${
    trace.requests.map((r) => `<div>${r.decision === "refused" || r.decision === "abandoned" ? "✖ not sent" : r.decision === "approved" ? "✓ you approved" : "✓ sent"} · ${escapeHtml(r.summary)} <span class="muted">${escapeHtml(r.status ? `${r.status}, ${r.why}` : r.why)}</span></div>`).join("")}</div>`);

  if (trace.blockedNavigations?.length) outcome.push(`<div class="result"><span class="muted">Pages that were kept from loading</span>${
    trace.blockedNavigations.map((b) => `<div>✖ ${escapeHtml(b.method === "GET" ? b.url : `${b.method} ${b.url}`)} <span class="muted">${escapeHtml(b.reason)}</span></div>`).join("")}</div>`);

  const steps = trace.steps.map((s, i) => renderStep(s, trace.steps[i - 1], trace.steps[i + 1], trace.endedAt, imageUrl)).join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Orbit trace: ${escapeHtml(trace.task.substring(0, 80))}</title>
<style>
  :root { color-scheme: light dark; --fg:#141110; --muted:#7a6e68; --line:#e6e1de; --bg:#ffffff; --card:#f6f3f1;
          --accent:#ff4a1c; --ok:#1f7a3a; --failed:#c8261b; --approved:#a15c00; }
  @media (prefers-color-scheme: dark) { :root { --fg:#f6f1ee; --muted:#a8968c; --line:#33261f; --bg:#120d0b; --card:#1c1512; --ok:#7bd88f; --failed:#ff6b4f; --approved:#f0b35a; } }
  * { box-sizing: border-box; }
  body { font: 14px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); background: var(--bg); max-width: 980px; margin: 0 auto; padding: 36px 20px 60px; }
  header { border-bottom: 1px solid var(--line); padding-bottom: 20px; margin-bottom: 24px; }
  .brand { font-weight: 800; font-size: 15px; letter-spacing: .2px; } .brand i { font-style: normal; color: var(--accent); }
  h1 { font-size: 22px; line-height: 1.3; margin: 10px 0 12px; font-weight: 650; }
  .status { display: inline-block; font-weight: 650; font-size: 13px; padding: 3px 10px; border-radius: 6px; color: #fff; background: var(--muted); }
  .status.ok { background: var(--ok); } .status.failed, .status.blocked { background: var(--failed); }
  .facts { display: flex; flex-wrap: wrap; gap: 4px 28px; margin-top: 14px; }
  .facts div { font-size: 13px; color: var(--muted); } .facts b { display: block; font-size: 17px; color: var(--fg); font-weight: 650; }
  .result { margin-top: 14px; padding: 10px 14px; border-radius: 8px; background: var(--card); }
  .result.guard, .result.failed { border-left: 3px solid var(--failed); }
  .muted { color: var(--muted); font-size: 12px; }
  .step { position: relative; padding: 0 0 18px 22px; border-left: 2px solid var(--line); margin-left: 6px; }
  .step::before { content: ""; position: absolute; left: -7px; top: 5px; width: 12px; height: 12px; border-radius: 50%; background: var(--bg); border: 2px solid var(--muted); }
  .step-head { display: flex; align-items: baseline; gap: 10px; } h2 { font-size: 15px; margin: 0; }
  .url { color: var(--muted); font-size: 12px; word-break: break-all; }
  .thought { margin: 8px 0; padding-left: 10px; border-left: 2px solid var(--accent); }
  .plan { margin: 8px 0; color: var(--muted); font-size: 13px; }
  .plan .in_progress { color: var(--fg); font-weight: 600; }
  .action { display: flex; flex-direction: column; gap: 10px; background: var(--card); border-radius: 8px; padding: 10px 12px; margin: 8px 0; }
  .action.blocked, .action.failed { box-shadow: inset 3px 0 0 var(--failed); } .action.approved { box-shadow: inset 3px 0 0 var(--approved); }
  .action-body { flex: 1; min-width: 0; }
  .line { display: flex; gap: 8px; align-items: baseline; } .line code { word-break: break-word; }
  .detail { font-size: 13px; margin-top: 4px; } .detail.guard { color: var(--failed); }
  .note { font-size: 13px; color: var(--muted); font-style: italic; margin: 4px 0; }
  code, pre { font: 12.5px/1.5 ui-monospace, "Cascadia Mono", Consolas, monospace; } pre { margin: 4px 0 0; white-space: pre-wrap; }
  .badge { flex: none; font-size: 11px; font-weight: 650; padding: 1px 7px; border-radius: 5px; color: #fff; background: var(--muted); }
  .badge.ok, .badge.finish { background: var(--ok); } .badge.failed, .badge.blocked { background: var(--failed); } .badge.approved { background: var(--approved); }
  @media (prefers-color-scheme: dark) { .status, .badge { color: #120d0b; } }
  /* Half a 1280 px page is the smallest that stays readable; the moments that matter
     (a stop, a failure, where the run ended) are full width. Click any to enlarge. */
  .shot { display: block; width: 100%; max-width: 640px; border: 1px solid var(--line); border-radius: 6px; cursor: zoom-in; }
  .action.blocked .shot, .action.failed .shot, .action.final .shot { max-width: none; }
  .shot.big { position: fixed; inset: 4vh 4vw; width: 92vw; height: 92vh; object-fit: contain; background: rgba(0,0,0,.85); border: 0; z-index: 10; cursor: zoom-out; }
  .seen summary { cursor: pointer; font-size: 12px; color: var(--muted); margin-top: 6px; }
  .seen pre { max-height: 260px; overflow: auto; background: var(--card); padding: 8px 10px; border-radius: 6px; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
</head>
<body>
<header>
  <div class="brand">Orbit<i>.</i> <span class="muted">run trace · started ${escapeHtml(trace.startedAt.replace("T", " ").substring(0, 19))} UTC</span></div>
  <h1>${escapeHtml(trace.task)}</h1>
  <span class="status ${statusClass}">${status}</span>
  <div class="facts">${facts.map(([k, v]) => `<div><b>${escapeHtml(v)}</b>${k}</div>`).join("")}</div>
  ${outcome.join("")}
</header>
${steps}
<script>
  // Click a screenshot (or focus it and press Enter) to see it full size.
  for (const img of document.querySelectorAll(".shot")) {
    const toggle = () => img.classList.toggle("big");
    img.addEventListener("click", toggle);
    img.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === "Escape") toggle(); });
  }
</script>
</body>
</html>
`;
}
