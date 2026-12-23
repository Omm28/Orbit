// ──────────────────────────────────────────────────
//  Orbit – Supported providers and the model each one uses
// ──────────────────────────────────────────────────

import { TokenPrice } from "./LLMClient";
import { envNumber } from "../utils/env";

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

/** List prices, USD per million tokens, for the default models. */
const LIST_PRICES: Record<string, TokenPrice> = {
  "gemini-3.1-flash-lite": { input: 0.25, output: 1.50 },
  "gpt-4o-mini":           { input: 0.15, output: 0.60 },
};

/**
 * What a model costs: ORBIT_COST_INPUT_PER_1M / ORBIT_COST_OUTPUT_PER_1M
 * when both are set, else a local model is free, else the list price of a
 * default model. Undefined for any other model, so no cost is made up.
 */
export function priceFor(provider: Provider, model: string): TokenPrice | undefined {
  if (process.env.ORBIT_COST_INPUT_PER_1M && process.env.ORBIT_COST_OUTPUT_PER_1M) {
    return { input: envNumber("ORBIT_COST_INPUT_PER_1M", 0), output: envNumber("ORBIT_COST_OUTPUT_PER_1M", 0) };
  }
  if (provider === "ollama") return { input: 0, output: 0 };
  return LIST_PRICES[model];
}

/** The model each provider uses when none is set. */
export const DEFAULT_MODELS: Record<Provider, string> = {
  gemini: "gemini-3.1-flash-lite",
  openai: "gpt-4o-mini",
  ollama: "llama3.1:8b",
};

/** The model a provider's client will call: its env override, or the default. */
export function modelFor(provider: Provider): string {
  const override = { gemini: process.env.GEMINI_MODEL, openai: process.env.OPENAI_MODEL, ollama: process.env.OLLAMA_MODEL }[provider];
  return override ?? DEFAULT_MODELS[provider];
}
