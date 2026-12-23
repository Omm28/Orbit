// ──────────────────────────────────────────────────
//  Orbit – Run naming
//  One name per run (time + task), used for its screenshot folder, trace
//  folder and recording, so files from different runs never collide.
// ──────────────────────────────────────────────────

/** Lower-case words joined by underscores, for file names: "Find the Price!" → "find_the_price". */
export function slugify(text: string, maxLength = 40): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").substring(0, maxLength).replace(/_+$/, "") || "run";
}

/** "2026-12-16T18-24-17-065Z_find_the_price": sortable by time, readable, safe on every OS. */
export function runId(task: string, startedAt: Date = new Date()): string {
  return `${startedAt.toISOString().replace(/[:.]/g, "-")}_${slugify(task)}`;
}
