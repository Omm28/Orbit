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

export interface LLMClient {
  chat(messages: ChatMessage[]): Promise<LLMReply>;
}
