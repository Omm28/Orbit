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
// Orbit's own model keys and collector settings (OTEL_EXPORTER_OTLP_HEADERS holds auth) are not task secrets: through the MCP
// server, a task from another agent could otherwise type them into a page.
const OWN_SETTINGS = /^(OTEL|PHOENIX|GEMINI|OPENAI|OLLAMA|LLM)_/;

/** The forms a value takes on its way out: as typed, JSON-escaped, and URL-encoded. */
function variants(value: string): string[] {
  const form = new URLSearchParams({ v: value }).toString().slice(2); // spaces as +, ! as %21
  return [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value), encodeURI(value), form, form.replace(/\+/g, "%20")];
}

/** One character of decoded text, and the span of the original text it came from. */
interface Decoded { text: string; from: number[]; to: number[] }

const utf8 = new TextDecoder("utf-8", { fatal: true });
const ESCAPES = /(?:%[0-9A-Fa-f]{2})+/y;

/**
 * Percent-decodes the whole text at once, remembering where each decoded
 * character came from. Decoding the whole text, not pieces of it, is what
 * makes the match independent of which characters a browser or a site chose
 * to encode, and of where a URL's separators fall. A broken escape ("50%",
 * a Latin-1 "%E9") is kept as it is and only affects itself.
 */
function percentDecode(text: string, plusIsSpace: boolean): Decoded {
  const out: Decoded = { text: "", from: [], to: [] };
  // One map entry per UTF-16 unit, as indexOf counts: an emoji is two.
  const emit = (chars: string, from: number, to: number) => {
    out.text += chars;
    for (let k = 0; k < chars.length; k++) { out.from.push(from); out.to.push(to); }
  };
  let i = 0;
  while (i < text.length) {
    // A run of %XX escapes is decoded together: one character can take several bytes.
    ESCAPES.lastIndex = i;
    const run = ESCAPES.exec(text);
    if (run) {
      const bytes = Uint8Array.from(run[0].match(/%../g)!, (e) => parseInt(e.slice(1), 16));
      let chars: string | undefined;
      try { chars = utf8.decode(bytes); } catch { /* not UTF-8: keep the escapes as written */ }
      if (chars !== undefined) emit(chars, i, i + run[0].length);
      else for (let k = 0; k < run[0].length; k++) emit(text[i + k], i + k, i + k + 1);
      i += run[0].length;
    } else {
      emit(plusIsSpace && text[i] === "+" ? " " : text[i], i, i + 1);
      i++;
    }
  }
  return out;
}

/**
 * The text decoded once, then again while escapes remain (a URL inside a
 * URL's query is encoded twice), each layer mapped back to the original.
 */
function decodeLayers(text: string, plusIsSpace: boolean): Decoded[] {
  const layers: Decoded[] = [];
  let current = percentDecode(text, plusIsSpace);
  layers.push(current);
  // A form-encoded value inside a URL's query still holds "+" for its spaces.
  const more = (t: string) => /%[0-9A-Fa-f]{2}/.test(t) || (plusIsSpace && t.includes("+"));
  while (layers.length < 5 && more(current.text)) {
    const next = percentDecode(current.text, plusIsSpace);
    const prev = current;
    current = {
      text: next.text,
      from: next.from.map((f) => prev.from[f]),
      to:   next.to.map((t) => prev.to[t - 1]),
    };
    layers.push(current);
  }
  return layers;
}

const tolerantDecode = (value: string) => percentDecode(value, false).text;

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
      if (OWN_SETTINGS.test(name)) {
        throw new Error(`{{secret:${name}}} is refused: ${name} is one of Orbit's own settings or keys. Put the password in a variable of its own, such as SITE_PASSWORD.`);
      }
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
   * and percent-encoded however a browser or site chose to encode it. The
   * text is decoded once with a map back to the original, each value is found
   * in the decoded text, and the original span it came from is masked.
   */
  mask(text: string): string {
    if (!this.forms.length) return text;
    let out = text;
    for (const form of this.forms) out = out.split(form).join(MASK);
    if (!/[%+]/.test(out)) return out;

    // A value that itself holds an escape ("pw%2Fx") is looked for decoded as well.
    const targets = [...new Set(this.values().flatMap((v) => [v, tolerantDecode(v)]))];
    const spans: Array<[number, number]> = [];
    for (const plusIsSpace of [false, true]) {
      for (const decoded of decodeLayers(out, plusIsSpace)) {
        for (const value of targets) {
          for (let at = decoded.text.indexOf(value); at !== -1; at = decoded.text.indexOf(value, at + value.length)) {
            spans.push([decoded.from[at], decoded.to[at + value.length - 1]]);
          }
        }
      }
    }
    if (!spans.length) return out;
    // Overlapping spans (the same value found both ways) become one mask.
    spans.sort((a, b) => a[0] - b[0]);
    let result = "";
    let cursor = 0;
    for (const [from, to] of spans) {
      if (to <= cursor) continue;
      result += out.slice(cursor, Math.max(from, cursor)) + (from >= cursor ? MASK : "");
      cursor = to;
    }
    return result + out.slice(cursor);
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
      chat: (messages, options) => llm.chat(
        messages.map((m) => ({ ...m, content: this.mask(m.content) })), options?.page ? { ...options, page: this.maskDeep(options.page) } : options),
    };
  }
}
