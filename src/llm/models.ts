// ──────────────────────────────────────────────────
//  Orbit – Supported providers and the model each one uses
// ──────────────────────────────────────────────────

export const PROVIDERS = ["gemini", "openai", "ollama"] as const;
export type Provider = (typeof PROVIDERS)[number];

/** One line telling a user how to get a working key for a provider. */
export function keyHelp(provider: string): string {
  switch (provider.toLowerCase()) {
    case "gemini": return "Get a free key at https://aistudio.google.com/apikey and put it in .env as GEMINI_API_KEY, or set LLM_PROVIDER=ollama to use a local model.";
    case "openai": return "Create a key at https://platform.openai.com/api-keys and put it in .env as OPENAI_API_KEY, or set LLM_PROVIDER=gemini or ollama.";
    default:       return "Check the provider settings in .env.";
  }
}

/** Why a provider cannot be used as configured (its key is not set), or undefined. */
export function missingKey(provider: string): string | undefined {
  const variable = { gemini: "GEMINI_API_KEY", openai: "OPENAI_API_KEY" }[provider.toLowerCase()];
  if (variable && !process.env[variable]) return `${variable} is not set. ${keyHelp(provider)}`;
  return undefined;
}

/** The model a provider's client will call: its env override, or the default. */
export function modelFor(provider: Provider): string {
  switch (provider) {
    case "gemini": return process.env.GEMINI_MODEL ?? "gemini-3.1-flash-lite";
    case "openai": return process.env.OPENAI_MODEL ?? "gpt-4o-mini";
    case "ollama": return process.env.OLLAMA_MODEL ?? "llama3.1:8b";
  }
}
