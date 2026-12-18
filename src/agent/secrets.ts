// ──────────────────────────────────────────────────
//  Orbit – Secrets in a task
//
//  A task names a secret instead of containing it:
//    orbit "Log in to example.com as ada with password {{secret:SITE_PASSWORD}}"
//  The model only ever sees the placeholder, and the executor puts the value
//  from the environment in at the moment it types.
//
//  Inside Orbit the page is kept as it is (checkpoints and the guardrails
//  need the real URLs). Masking happens in two layers:
//  1. Before Orbit turns the page into text: AgentRun builds a masked view of
//     each snapshot for the prompt, action labels, approval questions and the
//     trace, and Guardrails mask what they quote. This must come first: once
//     a value is JSON-escaped or cut to 40 characters, it no longer matches.
//  2. Where text leaves the process, as a second line of defence: the model's
//     prompt (maskingClient), the terminal and its questions (maskActive, used
//     by the logger), the trace file and the result.
//  Screenshots are separate: PageManager hides the value in the page for the
//  instant of the picture.
// ──────────────────────────────────────────────────

import { LLMClient } from "../llm/LLMClient";

const PLACEHOLDER = /\{\{secret:([A-Za-z_][A-Za-z0-9_]*)\}\}/g;
const MASK = "••••••";
// Masking replaces every occurrence: a short value ("admin", "1234") would
// blank out unrelated text the model needs to read.
const MIN_LENGTH = 6;

/** The forms a value takes on its way out: as typed, JSON-escaped, and URL-encoded. */
function variants(value: string): string[] {
  const form = new URLSearchParams({ v: value }).toString().slice(2); // spaces as +, ! as %21
  return [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), encodeURI(value), form, form.replace(/\+/g, "%20")];
}

const decode = (part: string) => { try { return decodeURIComponent(part); } catch { return part; } };
// A word of text that may be (part of) a URL, and the pieces a URL is made of.
const WORD = /([\s"'<>()[\]{},]+)/;
const URL_PIECE = /([/?&=#;:])/;

/**
 * Joins the pieces back, with each shortest run that `holds` a secret replaced
 * by the mask. Runs are found left to right: the first end that completes a
 * secret, then the latest start that still does.
 */
function maskPieces(pieces: string[], holds: (text: string) => boolean): string {
  let out = "";
  let start = 0;
  for (let end = 0; end < pieces.length; end++) {
    if (!holds(pieces.slice(start, end + 1).join(""))) continue;
    let from = end;
    while (!holds(pieces.slice(from, end + 1).join(""))) from--;
    out += pieces.slice(start, from).join("") + MASK;
    start = end + 1;
  }
  return out + pieces.slice(start).join("");
}

/** The secrets of the runs going on now, for output that has no run at hand (the logger). */
const active = new Set<Secrets>();

/** Text with the value of every running task's secrets replaced by dots. */
export function maskActive(text: string): string {
  let out = text;
  for (const secrets of active) out = secrets.mask(out);
  return out;
}

export class Secrets {
  private readonly forms: string[];

  private constructor(private readonly byName: Map<string, string>) {
    // Longest first across every secret, so an encoded form, or a secret that
    // contains another, is replaced whole rather than partly by a shorter one.
    this.forms = [...new Set([...byName.values()].flatMap(variants))].sort((a, b) => b.length - a.length);
  }

  static none(): Secrets {
    return new Secrets(new Map());
  }

  /** The secrets a task names, read from the environment. Throws when one is not set or too short. */
  static fromTask(task: string): Secrets {
    const values = new Map<string, string>();
    for (const [, name] of task.matchAll(PLACEHOLDER)) {
      const value = process.env[name];
      if (!value) throw new Error(`The task uses {{secret:${name}}}, but ${name} is not set in the environment.`);
      if (value.trim().length < MIN_LENGTH) {
        throw new Error(`${name} is shorter than ${MIN_LENGTH} characters, too short to mask without hiding other text.`);
      }
      values.set(name, value);
    }
    return new Secrets(values);
  }

  /** Masks everything the logger prints until the returned function is called. */
  activate(): () => void {
    active.add(this);
    return () => { active.delete(this); };
  }

  /**
   * The text to type, with placeholders replaced by their values. Only the
   * secrets the task itself names can be filled, so a page that talks the
   * model into typing {{secret:GEMINI_API_KEY}} gets nothing.
   */
  fill(text: string): string {
    return text.replace(PLACEHOLDER, (_, name: string) => {
      const value = this.byName.get(name);
      if (value === undefined) throw new Error(`{{secret:${name}}} is not named in the task, so Orbit will not fill it in.`);
      return value;
    });
  }

  /** The values as they appear on a page, for hiding them in screenshots. */
  values(): string[] {
    return [...this.byName.values()];
  }

  /**
   * The text with every secret value replaced by dots: as typed, JSON-escaped,
   * and inside a URL however it was encoded. Browsers and sites encode
   * different characters, so a URL is decoded to find the value, and the
   * smallest run of its pieces that holds it is masked: the value may itself
   * contain a "/" or ":" that splits it over several pieces.
   */
  mask(text: string): string {
    let out = text;
    for (const form of this.forms) out = out.split(form).join(MASK);
    if (!/[%+]/.test(out)) return out;
    const values = this.values();
    const holds = (piece: string) => [decode(piece), decode(piece.replace(/\+/g, " "))].some((d) => values.some((v) => d.includes(v)));
    return out.split(WORD).map((word) => (/[%+]/.test(word) ? maskPieces(word.split(URL_PIECE), holds) : word)).join("");
  }

  /** A copy of any JSON-like value with every string masked. */
  maskDeep<T>(value: T): T {
    if (!this.forms.length) return value;
    if (typeof value === "string") return this.mask(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.maskDeep(v)) as T;
    if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.maskDeep(v)])) as T;
    }
    return value;
  }

  /** The client, with every message masked before it is sent: the page may echo a secret back. */
  maskingClient(llm: LLMClient): LLMClient {
    if (!this.forms.length) return llm;
    return {
      name: llm.name,
      chat: (messages, options) => llm.chat(messages.map((m) => ({ ...m, content: this.mask(m.content) })), options),
    };
  }
}
