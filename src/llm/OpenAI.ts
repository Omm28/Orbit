// ──────────────────────────────────────────────────
//  Orbit – OpenAI LLM client
// ──────────────────────────────────────────────────

import OpenAI from "openai";
import { ChatMessage } from "../types";
import { logger } from "../utils/logger";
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
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error("OPENAI_API_KEY is not set in environment variables.");
    this.model  = process.env.OPENAI_MODEL ?? "gpt-4o-mini";
    this.client = new OpenAI({ apiKey });
    logger.info(`LLM: OpenAI / ${this.model}`);
  }

  async chat(messages: ChatMessage[], options: ChatOptions = {}): Promise<LLMReply> {
    logger.dim(`Sending ${messages.length} message(s) to ${this.model} …`);

    const response = await this.client.chat.completions.create({
      model: this.model,
      messages: messages.map(toOpenAIMessage),
      temperature: 0,
      response_format: { type: "json_object" },
    }, { signal: options.signal });

    const content = response.choices[0]?.message?.content ?? "";
    logger.dim(`LLM responded (${content.length} chars).`);
    return {
      text: content,
      usage: response.usage
        ? { inputTokens: response.usage.prompt_tokens, outputTokens: response.usage.completion_tokens }
        : undefined,
    };
  }
}
