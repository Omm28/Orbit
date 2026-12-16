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
