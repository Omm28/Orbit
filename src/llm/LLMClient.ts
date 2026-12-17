import { ChatMessage } from "../types";

/** Token counts as reported by the provider. */
export interface TokenUsage {
  inputTokens:  number;
  outputTokens: number;
}

export interface LLMReply {
  text: string;
  /** Missing when the provider did not report usage. */
  usage?: TokenUsage;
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
