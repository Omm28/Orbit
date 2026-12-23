import { ChatMessage } from "../types";
import { ChatOptions, LLMClient, LLMReply } from "./LLMClient";
import { logger } from "../utils/logger";
import { modelFor, priceFor } from "./models";

export class OllamaClient implements LLMClient {
  private baseUrl: string;
  private model: string;
  /** Set once the model refuses an image: many local models read text only. */
  private textOnly = false;

  constructor() {
    this.baseUrl = process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
    this.model = modelFor("ollama");
    logger.info(`LLM: Ollama / ${this.model} at ${this.baseUrl}`);
  }

  async chat(messages: ChatMessage[], options: ChatOptions = {}): Promise<LLMReply> {
    const withImages = !this.textOnly && messages.some((m) => m.images?.length);
    let response = await this.request(messages, withImages, options);
    if (withImages && response.status === 400) {
      const error = await this.errorText(response);
      if (!/multimodal|image/i.test(error)) throw new Error(`Ollama API error: 400 ${error}`);
      // The screenshot is a fallback; a text-only model still has the element list.
      logger.warn(`${this.model} cannot read images; screenshots will not be sent to it.`);
      this.textOnly = true;
      response = await this.request(messages, false, options);
    }
    if (!response.ok) {
      throw new Error(`Ollama API error: ${response.status} ${await this.errorText(response)}`);
    }

    const data = await response.json();
    return {
      text: data.message?.content ?? "",
      provider: "ollama",
      model: this.model,
      price: priceFor("ollama", this.model),
      usage: typeof data.prompt_eval_count === "number"
        ? { inputTokens: data.prompt_eval_count, outputTokens: data.eval_count ?? 0 }
        : undefined,
    };
  }

  private request(messages: ChatMessage[], withImages: boolean, options: ChatOptions): Promise<Response> {
    return fetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      signal: options.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.model,
        // Ollama takes images as bare base64 strings on the message.
        messages: messages.map((m) => ({
          role: m.role,
          content: m.content,
          ...(withImages && m.images?.length ? { images: m.images.map((img) => img.data) } : {}),
        })),
        format: "json",
        stream: false,
        options: { temperature: 0 },
      }),
    });
  }

  /** Ollama's own reason ({"error": "..."}), which says far more than "Bad Request". */
  private async errorText(response: Response): Promise<string> {
    const body = await response.text().catch(() => "");
    try {
      return JSON.parse(body).error ?? response.statusText;
    } catch {
      return body.trim() || response.statusText;
    }
  }
}
