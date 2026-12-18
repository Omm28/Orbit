import { ChatMessage } from "../types";
import { ChatOptions, LLMClient, LLMReply } from "./LLMClient";
import { logger } from "../utils/logger";
import { modelFor, priceFor } from "./models";

export class OllamaClient implements LLMClient {
  private baseUrl: string;
  private model: string;

  constructor() {
    this.baseUrl = process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
    this.model = modelFor("ollama");
    logger.info(`LLM: Ollama / ${this.model} at ${this.baseUrl}`);
  }

  async chat(messages: ChatMessage[], options: ChatOptions = {}): Promise<LLMReply> {
    const response = await fetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      signal: options.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        // Ollama takes images as bare base64 strings on the message.
        messages: messages.map((m) => ({
          role: m.role,
          content: m.content,
          ...(m.images?.length ? { images: m.images.map((img) => img.data) } : {}),
        })),
        format: "json",
        stream: false,
        options: { temperature: 0 },
      }),
    });
    if (!response.ok) {
      throw new Error(`Ollama API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    return {
      text: data.message?.content ?? "",
      price: priceFor("ollama", this.model),
      usage: typeof data.prompt_eval_count === "number"
        ? { inputTokens: data.prompt_eval_count, outputTokens: data.eval_count ?? 0 }
        : undefined,
    };
  }
}
