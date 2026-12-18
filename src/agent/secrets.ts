// ──────────────────────────────────────────────────
//  Orbit – Secrets in a task
//
//  A task names a secret instead of containing it:
//    orbit "Log in to example.com as ada with password {{secret:SITE_PASSWORD}}"
//  The model, the terminal and the trace only ever see the placeholder. The
//  executor puts the value from the environment in at the moment it types,
//  and snapshots mask the value wherever the page shows it again.
// ──────────────────────────────────────────────────

const PLACEHOLDER = /\{\{secret:([A-Za-z_][A-Za-z0-9_]*)\}\}/g;
const MASK = "••••••";
const MIN_LENGTH = 4;

export class Secrets {
  private constructor(private readonly values_: Map<string, string>) {}

  static none(): Secrets {
    return new Secrets(new Map());
  }

  /** The secrets a task names, read from the environment. Throws when one is not set. */
  static fromTask(task: string): Secrets {
    const values = new Map<string, string>();
    for (const [, name] of task.matchAll(PLACEHOLDER)) {
      const value = process.env[name];
      if (!value) throw new Error(`The task uses {{secret:${name}}}, but ${name} is not set in the environment.`);
      // Masking replaces every occurrence, so "1" would turn every price on the page into dots.
      if (value.length < MIN_LENGTH) throw new Error(`${name} is shorter than ${MIN_LENGTH} characters, too short to mask safely.`);
      values.set(name, value);
    }
    return new Secrets(values);
  }

  /**
   * The text to type, with placeholders replaced by their values. Only the
   * secrets the task itself names can be filled, so a page that talks the
   * model into typing {{secret:GEMINI_API_KEY}} gets nothing.
   */
  fill(text: string): string {
    return text.replace(PLACEHOLDER, (_, name: string) => {
      const value = this.values_.get(name);
      if (value === undefined) throw new Error(`{{secret:${name}}} is not named in the task, so Orbit will not fill it in.`);
      return value;
    });
  }

  /** The secret values, for code that has to hide them itself (screenshots). */
  values(): string[] {
    return [...this.values_.values()];
  }

  /** The text with every secret value replaced by dots. */
  mask(text: string): string;
  mask(text: string | undefined): string | undefined;
  mask(text: string | undefined): string | undefined {
    if (!text) return text;
    let out = text;
    for (const value of this.values_.values()) out = out.split(value).join(MASK);
    return out;
  }
}
