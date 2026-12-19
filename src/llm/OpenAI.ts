// ──────────────────────────────────────────────────
//  Orbit – OpenAI LLM client
// ──────────────────────────────────────────────────

import OpenAI from "openai";
import { ChatMessage } from "../types";
import { logger } from "../utils/logger";
import { missingKey, modelFor, priceFor } from "./models";
import { ChatOptions, LLMClient, LLMReply } from "./LLMClient";

/** Plain text, or text plus images as content parts (user messages only). */
export function toOpenAIMessage(msg: ChatMessage): OpenAI.Chat.Completions.ChatCompletionMessageParam {
  if (msg.role !== "user" || !msg.images?.length) return { role: msg.role, content: msg.content };
  return {
    role: "user",
    content: [
      { type: "text", text: msg.content },
      ...msg.images.map((img) => ({
        type: "image_url" as const,
        image_url: { url: `data:${img.mimeType};base64,${img.data}` },
      })),
    ],
  };
}

export class OpenAIClient implements LLMClient {
  private client: OpenAI;
  private model: string;

  constructor() {
    const missing = missingKey("openai");
    if (missing) throw new Error(missing);
    const apiKey = process.env.OPENAI_API_KEY;
    this.model  = modelFor("openai");
    this.client = new OpenAI({ apiKey });
    logger.info(`LLM: OpenAI / ${this.model}`);
  }

  async chat(messages: ChatMessage[], options: ChatOptions = {}): Promise<LLMReply> {
    const response = await this.client.chat.completions.create({
      model: this.model,
      messages: messages.map(toOpenAIMessage),
      temperature: 0,
      response_format: { type: "json_object" },
    }, { signal: options.signal });

    const content = response.choices[0]?.message?.content ?? "";
    return {
      text: content,
      provider: "openai",
      model: response.model ?? this.model,
      price: priceFor("openai", this.model),
      usage: response.usage
        ? { inputTokens: response.usage.prompt_tokens, outputTokens: response.usage.completion_tokens }
        : undefined,
    };
  }
}
