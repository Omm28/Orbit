import { GoogleGenAI } from "@google/genai";
import { ChatMessage } from "../types";
import { ChatOptions, LLMClient, LLMReply } from "./LLMClient";
import { logger } from "../utils/logger";

export class GeminiClient implements LLMClient {
  private client: GoogleGenAI;
  private model: string;

  constructor() {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) throw new Error("GEMINI_API_KEY is not set in environment variables.");
    this.model = process.env.GEMINI_MODEL ?? "gemini-3.1-flash-lite";
    this.client = new GoogleGenAI({ apiKey });
    logger.info(`LLM: Gemini / ${this.model}`);
  }

  async chat(messages: ChatMessage[], options: ChatOptions = {}): Promise<LLMReply> {
    let systemInstruction = "";
    const contents: any[] = [];

    for (const msg of messages) {
      if (msg.role === "system") {
        systemInstruction += msg.content + "\n";
      } else {
        contents.push({
          role: msg.role === "assistant" ? "model" : "user",
          parts: [
            { text: msg.content },
            ...(msg.images ?? []).map((img) => ({ inlineData: { mimeType: img.mimeType, data: img.data } })),
          ],
        });
      }
    }

    // No retry here: FallbackClient decides what a failure means (cooldown,
    // backup model) and the agent retries with backoff, honouring any
    // "retry in Ns" hint in the error.
    logger.dim(`Sending ${messages.length} message(s) to Gemini …`);
    const response = await this.client.models.generateContent({
      model: this.model,
      contents,
      config: {
        systemInstruction: systemInstruction.trim() || undefined,
        temperature: 0,
        responseMimeType: "application/json",
        abortSignal: options.signal,
      },
    });

    const content = response.text ?? "";
    logger.dim(`LLM responded (${content.length} chars).`);
    const meta = response.usageMetadata;
    return {
      text: content,
      usage: meta?.promptTokenCount !== undefined
        ? {
            inputTokens:  meta.promptTokenCount,
            // Thinking tokens are billed as output.
            outputTokens: (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0),
          }
        : undefined,
    };
  }
}
