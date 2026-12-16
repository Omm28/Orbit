import { ChatMessage } from "../types";
import { ChatOptions, LLMClient, LLMReply } from "./LLMClient";
import { logger } from "../utils/logger";

export class OllamaClient implements LLMClient {
  private baseUrl: string;
  private model: string;

  constructor() {
    this.baseUrl = process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
    this.model = process.env.OLLAMA_MODEL ?? "llama3.1:8b";
    logger.info(`LLM: Ollama / ${this.model} at ${this.baseUrl}`);
  }

  async chat(messages: ChatMessage[], options: ChatOptions = {}): Promise<LLMReply> {
    logger.dim(`Sending ${messages.length} message(s) to Ollama …`);

    try {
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
          options: {
            temperature: 0,
          },
        }),
      });

      if (!response.ok) {
        throw new Error(`Ollama API error: ${response.status} ${response.statusText}`);
      }

      const data = await response.json();
      const content = data.message?.content ?? "";
      logger.dim(`LLM responded (${content.length} chars).`);
      return {
        text: content,
        usage: typeof data.prompt_eval_count === "number"
          ? { inputTokens: data.prompt_eval_count, outputTokens: data.eval_count ?? 0 }
          : undefined,
      };
    } catch (error) {
      logger.error(`Ollama request failed: ${error}`);
      throw error;
    }
  }
}
