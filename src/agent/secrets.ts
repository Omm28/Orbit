// ──────────────────────────────────────────────────
//  Orbit – Secrets in a task
//
//  A task names a secret instead of containing it:
//    orbit "Log in to example.com as ada with password {{secret:SITE_PASSWORD}}"
//  The model only ever sees the placeholder, and the executor puts the value
//  from the environment in at the moment it types.
//
//  Inside Orbit the page is kept as it is (checkpoints and the guardrails
//  need the real URLs). The value is masked where text leaves the process:
//  the model's prompt (maskingClient), the terminal and its questions
//  (maskActive, used by the logger), the trace, the result, and screenshots
//  (PageManager hides it in the page for the instant of the picture).
// ──────────────────────────────────────────────────

import { LLMClient } from "../llm/LLMClient";

const PLACEHOLDER = /\{\{secret:([A-Za-z_][A-Za-z0-9_]*)\}\}/g;
const MASK = "••••••";
// Masking replaces every occurrence: a short value ("admin", "1234") would
// blank out unrelated text the model needs to read.
const MIN_LENGTH = 6;

/** The forms a value takes on its way out: as typed, and as a URL carries it. */
function variants(value: string): string[] {
  const form = new URLSearchParams({ v: value }).toString().slice(2); // spaces as +, ! as %21
  const all = [value, encodeURIComponent(value), encodeURI(value), form, form.replace(/\+/g, "%20")];
  // Longest first, so an encoded form is replaced whole, not partly by a shorter one.
  return [...new Set(all)].sort((a, b) => b.length - a.length);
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
    this.forms = [...byName.values()].flatMap(variants);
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

  /** The text with every secret value, plain or URL-encoded, replaced by dots. */
  mask(text: string): string {
    let out = text;
    for (const form of this.forms) out = out.split(form).join(MASK);
    return out;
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
