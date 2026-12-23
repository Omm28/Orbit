// ──────────────────────────────────────────────────
//  Orbit – Numeric settings from the environment
//  Number("two") is NaN, and NaN quietly breaks limits (attempt >= NaN is
//  never true, so a retry loop never ends). Read numbers through here: a
//  bad value fails loudly with the variable's name instead.
// ──────────────────────────────────────────────────

function read(name: string): string | undefined {
  const raw = process.env[name];
  return raw === undefined || raw.trim() === "" ? undefined : raw.trim();
}

/** An integer setting, at least min. Unset or empty gives the default. */
export function envInt(name: string, fallback: number, min = 0): number {
  const raw = read(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be a whole number of at least ${min}, got "${raw}".`);
  }
  return value;
}

/**
 * Every numeric setting Orbit reads, with its default and lowest allowed
 * value, in one place, so the CLI can check them all before a run starts.
 */
const SETTINGS = {
  MAX_STEPS:                   { fallback: 20,      min: 1 },
  MAX_RETRIES:                 { fallback: 3,       min: 1 },
  LLM_PROVIDER_RETRIES:        { fallback: 2,       min: 0 },
  LLM_PROVIDER_RETRY_DELAY_MS: { fallback: 5000,    min: 0 },
  MAX_HISTORY_IN_PROMPT:       { fallback: 15,      min: 1 },
  MAX_REPAIR_ATTEMPTS:         { fallback: 2,       min: 0 },
  LLM_FALLBACK_COOLDOWN_MS:    { fallback: 60_000,  min: 0 },
  LLM_TIMEOUT_MS:              { fallback: 120_000, min: 0 },
} as const;

export type Setting = keyof typeof SETTINGS;

/** A numeric setting from the environment, or its default. Throws on a bad value. */
export function setting(name: Setting): number {
  const { fallback, min } = SETTINGS[name];
  return envInt(name, fallback, min);
}

/** The on/off settings. "yes" or "1" used to read as off without a word. */
const FLAGS = ["HEADLESS", "RECORD_VIDEO", "ORBIT_VISION", "ORBIT_TRACE", "NON_INTERACTIVE", "ORBIT_OTEL", "ORBIT_OTEL_CONTENT"] as const;

/** An on/off setting: true/false, 1/0, yes/no or on/off, any case. Unset or empty gives the default. */
export function envFlag(name: (typeof FLAGS)[number], fallback: boolean): boolean {
  const raw = read(name)?.toLowerCase();
  if (raw === undefined) return fallback;
  if (["true", "1", "yes", "on"].includes(raw))  return true;
  if (["false", "0", "no", "off"].includes(raw)) return false;
  throw new Error(`${name} must be true or false, got "${process.env[name]}".`);
}

/** Throws the first invalid setting, prices and on/off settings included, with its name. */
export function checkSettings(): void {
  for (const name of Object.keys(SETTINGS) as Setting[]) setting(name);
  for (const name of FLAGS) envFlag(name, false);
  envNumber("ORBIT_COST_INPUT_PER_1M", 0);
  envNumber("ORBIT_COST_OUTPUT_PER_1M", 0);
}

/** A decimal setting, at least min. Unset or empty gives the default. */
export function envNumber(name: string, fallback: number, min = 0): number {
  const raw = read(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) {
    throw new Error(`${name} must be a number of at least ${min}, got "${raw}".`);
  }
  return value;
}
