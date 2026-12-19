import { ChatMessage } from "../types";

/** Token counts as reported by the provider. */
export interface TokenUsage {
  inputTokens:  number;
  outputTokens: number;
}

export interface TokenPrice {
  input:  number;
  output: number;
}

export interface LLMReply {
  text: string;
  /** Missing when the provider did not report usage. */
  usage?: TokenUsage;
  /** USD per million tokens for the model that replied; missing when unknown. */
  price?: TokenPrice;
  /** Which provider and model replied, for tracing: with a backup model, not always the primary. */
  provider?: string;
  model?: string;
}

export interface ChatOptions {
  /** Aborted when the caller gives up (timeout); clients pass it to the SDK so the request really stops. */
  signal?: AbortSignal;
}

export interface LLMClient {
  /** Shown in the run header when the client is passed in directly. */
  readonly name?: string;
  chat(messages: ChatMessage[], options?: ChatOptions): Promise<LLMReply>;
}
