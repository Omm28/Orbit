import { afterEach, describe, expect, it, vi } from "vitest";
import { OllamaClient } from "../../src/llm/Ollama";

const image = { mimeType: "image/png" as const, data: "iVBORw0KGgo=" };
const ok = () => new Response(JSON.stringify({ message: { content: "{}" }, prompt_eval_count: 10, eval_count: 2 }));
const refused = () => new Response(JSON.stringify({ error: "Multimodal data provided, but model does not support multimodal requests." }), { status: 400 });

describe("OllamaClient", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("drops the screenshot for a text-only model, then stops sending it", async () => {
    const bodies: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      bodies.push(body);
      return body.messages.some((m: any) => m.images) ? refused() : ok();
    }));
    const client = new OllamaClient();
    const messages = [{ role: "user" as const, content: "look", images: [image] }];

    expect((await client.chat(messages)).text).toBe("{}");
    await client.chat(messages);
    expect(bodies.map((b) => b.messages[0].images !== undefined)).toEqual([true, false, false]);
  });

  it("says why a request failed, in Ollama's words", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: 'model "llama9" not found' }), { status: 404 })));
    await expect(new OllamaClient().chat([{ role: "user", content: "hi" }])).rejects.toThrow('Ollama API error: 404 model "llama9" not found');
  });
});
