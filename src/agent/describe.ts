// ──────────────────────────────────────────────────
//  Orbit – Actions in words
//  One short line per action for the terminal, the approval question and
//  the trace: click [4] "Buy now", not {"action":"click","orbitId":4}.
// ──────────────────────────────────────────────────

import { AgentAction, PageSnapshot } from "../types";

const clip = (s: string, n = 40) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** What a person would call the element: its text, label, placeholder or name. */
export function elementLabel(snapshot: PageSnapshot | undefined, orbitId: number): string | undefined {
  const el = snapshot?.elements.find((e) => e.orbitId === orbitId);
  if (!el) return undefined;
  const value = el.type === "password" ? undefined : el.value;
  const text = [el.text, el.ariaLabel, value, el.placeholder, el.title, el.name]
    .find((t) => t && t.trim())?.replace(/\s+/g, " ").trim();
  return text ? clip(text) : el.tag;
}

/** The element as [n] "label", or just [n] when it is not in the snapshot. */
function target(snapshot: PageSnapshot | undefined, orbitId: number): string {
  const label = elementLabel(snapshot, orbitId);
  return label ? `[${orbitId}] "${label}"` : `[${orbitId}]`;
}

/** The typed text, or dots for a password field so it never reaches a log or trace. */
function typed(text: string, snapshot: PageSnapshot | undefined, orbitId: number): string {
  const el = snapshot?.elements.find((e) => e.orbitId === orbitId);
  return el?.type === "password" ? "••••••" : `"${clip(text)}"`;
}

/** The action with any text typed into a password field replaced, for logs and traces. */
export function redact(action: AgentAction, snapshot?: PageSnapshot): AgentAction {
  if (action.action !== "type") return action;
  const el = snapshot?.elements.find((e) => e.orbitId === action.orbitId);
  return el?.type === "password" ? { ...action, text: "••••••" } : action;
}

/** One line for an action, e.g. `type "laptop" into [0] "Search products"`. */
export function describeAction(action: AgentAction, snapshot?: PageSnapshot): string {
  switch (action.action) {
    case "navigate":       return `open ${action.url}`;
    case "click":          return `click ${target(snapshot, action.orbitId)}`;
    case "type":           return `type ${typed(action.text, snapshot, action.orbitId)} into ${target(snapshot, action.orbitId)}`;
    case "press":          return `press ${action.key} in ${target(snapshot, action.orbitId)}`;
    case "hover":          return `hover ${target(snapshot, action.orbitId)}`;
    case "select":         return `select "${clip(action.value)}" in ${target(snapshot, action.orbitId)}`;
    case "scroll":         return `scroll ${action.direction}`;
    case "uploadFile":     return `upload ${action.filePath} to ${target(snapshot, action.orbitId)}`;
    case "downloadFile":   return `download from ${target(snapshot, action.orbitId)}`;
    case "goBack":         return "go back";
    case "goForward":      return "go forward";
    case "refresh":        return "refresh the page";
    case "switchTab":      return `switch to tab ${action.tabId}`;
    case "waitForElement": return `wait for ${clip(action.selector)}`;
    case "waitForText":    return `wait for "${clip(action.text)}"`;
    case "readPage":       return "read the page";
    case "finish":         return "finish";
  }
}

/** The action as a question's object: `clicking "Buy now"`, `opening https://…`. */
export function actionPhrase(action: AgentAction, snapshot?: PageSnapshot): string {
  const label = "orbitId" in action ? elementLabel(snapshot, action.orbitId) : undefined;
  const what = label ? `"${label}"` : "orbitId" in action ? `element [${action.orbitId}]` : "";
  switch (action.action) {
    case "click":        return `clicking ${what}`;
    case "type":         return `typing into ${what}`;
    case "press":        return `pressing ${action.key} in ${what}`;
    case "select":       return `selecting "${clip(action.value)}" in ${what}`;
    case "uploadFile":   return `uploading ${action.filePath}`;
    case "downloadFile": return `downloading from ${what}`;
    case "navigate":     return `opening ${action.url}`;
    default:             return describeAction(action, snapshot);
  }
}

/** True when orbitId refers to the same element (by what the model sees of it) in both snapshots. */
export function sameElement(before: PageSnapshot, after: PageSnapshot, orbitId: number): boolean {
  if (before.url !== after.url) return false;
  const a = before.elements.find((e) => e.orbitId === orbitId);
  const b = after.elements.find((e) => e.orbitId === orbitId);
  if (!a || !b) return false;
  const keys = ["tag", "id", "name", "type", "text", "placeholder", "ariaLabel", "role", "href"] as const;
  return keys.every((k) => a[k] === b[k]);
}
