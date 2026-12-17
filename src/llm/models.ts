// ──────────────────────────────────────────────────
//  Orbit – Supported providers and the model each one uses
// ──────────────────────────────────────────────────

export const PROVIDERS = ["gemini", "openai", "ollama"] as const;
export type Provider = (typeof PROVIDERS)[number];

/** The model a provider's client will call: its env override, or the default. */
export function modelFor(provider: Provider): string {
  switch (provider) {
    case "gemini": return process.env.GEMINI_MODEL ?? "gemini-3.1-flash-lite";
    case "openai": return process.env.OPENAI_MODEL ?? "gpt-4o-mini";
    case "ollama": return process.env.OLLAMA_MODEL ?? "llama3.1:8b";
  }
}
