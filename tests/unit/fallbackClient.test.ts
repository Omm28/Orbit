import { describe, expect, it } from "vitest";
import { FallbackClient, classifyLlmError, providerMessage, retryAfterMs, withTimeout } from "../../src/llm/FallbackClient";

/** A fake model: replies with its name, or throws the next queued error. */
function fakeModel(name: string) {
  const errors: (Error | null)[] = [];
  let calls = 0;
  return {
    get calls() { return calls; },
    failNext(...errs: Error[]) { errors.push(...errs); },
    chat: async () => {
      calls++;
      const err = errors.shift();
      if (err) throw err;
      return { text: name };
    },
  };
}

function setup(cooldownMs = 60_000) {
  let time = 0;
  const primary = fakeModel("primary");
  const backup = fakeModel("backup");
  const client = new FallbackClient(
    { name: "gemini", client: primary },
    { name: "ollama", client: backup },
    { cooldownMs, now: () => time },
  );
  return { primary, backup, client, advance: (ms: number) => { time += ms; } };
}

const ask = async (c: FallbackClient) => (await c.chat([{ role: "user", content: "hi" }])).text;

describe("classifyLlmError", () => {
  it.each([
    ["429 Too Many Requests", "rate_limit"],
    ["RESOURCE_EXHAUSTED: quota exceeded", "rate_limit"],
    ["401 Unauthorized", "auth"],
    ["API key not valid", "auth"],
    ["fetch failed", "network"],
    ["connect ECONNREFUSED 127.0.0.1:11434", "network"],
    ["503 Service Unavailable", "network"],
    ["400 Bad Request: invalid argument", "other"],
  ])("%s → %s", (message, kind) => {
    expect(classifyLlmError(new Error(message))).toBe(kind);
  });
});

describe("FallbackClient", () => {
  it("uses the primary when it works", async () => {
    const { client, backup } = setup();
    expect(await ask(client)).toBe("primary");
    expect(backup.calls).toBe(0);
  });

  it("after a rate limit, uses the backup until the cooldown ends, then retries the primary", async () => {
    const { client, primary, advance } = setup(60_000);
    primary.failNext(new Error("429 rate limited"));

    expect(await ask(client)).toBe("backup");
    advance(30_000);
    expect(await ask(client)).toBe("backup");
    expect(primary.calls).toBe(1);

    advance(31_000);
    expect(await ask(client)).toBe("primary");
  });

  it("stops using the primary for the whole run after an auth error", async () => {
    const { client, primary, advance } = setup();
    primary.failNext(new Error("401 Unauthorized"));
    await ask(client);
    advance(10 * 60_000);
    expect(await ask(client)).toBe("backup");
    expect(primary.calls).toBe(1);
  });

  it("falls back for one request only on other errors", async () => {
    const { client, primary } = setup();
    primary.failNext(new Error("400 Bad Request"));
    expect(await ask(client)).toBe("backup");
    expect(await ask(client)).toBe("primary");
  });

  it("reports both errors when primary and backup both fail", async () => {
    const { client, primary, backup } = setup();
    primary.failNext(new Error("503 Service Unavailable"));
    backup.failNext(new Error("connect ECONNREFUSED"));
    await expect(ask(client)).rejects.toThrow(/Both LLM providers failed.*503.*ECONNREFUSED/);
  });

  it("treats a request that takes too long as a network failure and uses the backup", async () => {
    let time = 0;
    const hanging = { chat: () => new Promise<never>(() => {}) };
    const backup = fakeModel("backup");
    const client = new FallbackClient(
      { name: "gemini", client: hanging },
      { name: "ollama", client: backup },
      { timeoutMs: 20, cooldownMs: 1000, now: () => time },
    );

    expect(await ask(client)).toBe("backup");
    // The timeout started a cooldown, so the next request goes straight to the backup.
    expect(await ask(client)).toBe("backup");
    expect(backup.calls).toBe(2);
  });

  it("names the provider and limit in a timeout error", async () => {
    const hanging = { chat: () => new Promise<never>(() => {}) };
    const client = new FallbackClient({ name: "gemini", client: hanging }, { name: "ollama", client: null }, { timeoutMs: 20 });
    await expect(ask(client)).rejects.toThrow(/gemini request timed out/);
  });

  it("keeps trying the primary during a cooldown when there is no backup", async () => {
    let time = 0;
    const primary = fakeModel("primary");
    primary.failNext(new Error("429"));
    const client = new FallbackClient({ name: "gemini", client: primary }, { name: "ollama", client: null }, { now: () => time });

    await expect(ask(client)).rejects.toThrow("429");
    expect(await ask(client)).toBe("primary");
  });

  it("tries the primary during its cooldown when the backup fails too", async () => {
    const { client, primary, backup } = setup(60_000);
    primary.failNext(new Error("503 UNAVAILABLE"));
    backup.failNext(new Error("fetch failed"));
    await expect(ask(client)).rejects.toThrow(/Both LLM providers failed/);

    // Cooling down: the backup is asked first, fails, and the primary answers.
    backup.failNext(new Error("fetch failed"));
    expect(await ask(client)).toBe("primary");
    // It worked, so the cooldown is over and the next request goes straight to it.
    expect(await ask(client)).toBe("primary");
    expect(backup.calls).toBe(2);
  });

  it("does not retry a primary disabled for bad credentials", async () => {
    const { client, primary, backup } = setup();
    primary.failNext(new Error("401 Unauthorized"));
    expect(await ask(client)).toBe("backup");
    backup.failNext(new Error("fetch failed"));
    await expect(ask(client)).rejects.toThrow(/fetch failed/);
    expect(primary.calls).toBe(1);
  });

  it("keeps reporting the rejected key when the backup fails later, not just the backup's error", async () => {
    const { client, primary, backup } = setup();
    primary.failNext(new Error("API key not valid"));
    backup.failNext(new Error("fetch failed"), new Error("fetch failed"));
    await expect(ask(client)).rejects.toThrow(/gemini: API key not valid; ollama: fetch failed/);
    await expect(ask(client)).rejects.toThrow(/gemini: API key not valid; ollama: fetch failed/);
  });
});

describe("FallbackClient.create", () => {
  it("fails at once, with how to get a key, when the primary has no key and there is no backup", () => {
    const before = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      expect(() => FallbackClient.create("gemini")).toThrow(/GEMINI_API_KEY is not set\. Get a free key at https:\/\/aistudio/);
    } finally {
      if (before !== undefined) process.env.GEMINI_API_KEY = before;
    }
  });
});

describe("timeouts and retry hints", () => {
  it("the caller's stop signal and the page reach the provider's client", async () => {
    let got: { signal?: AbortSignal; page?: unknown } | undefined;
    const client = new FallbackClient({ name: "a", client: { chat: async (_, o) => { got = o; return { text: "" }; } } }, { name: "none", client: null });
    const stop = new AbortController();
    const page = { url: "https://x.test/" } as never;
    await client.chat([], { signal: stop.signal, page });
    expect(got!.page).toBe(page);
    expect(got!.signal!.aborted).toBe(false);
    stop.abort();
    expect(got!.signal!.aborted).toBe(true);
  });

  it("aborts the request's signal when it times out, so the HTTP call stops", async () => {
    let seen: AbortSignal | undefined;
    const hang = (signal: AbortSignal) => { seen = signal; return new Promise<never>(() => {}); };
    await expect(withTimeout(hang, 20, "gemini")).rejects.toThrow(/gemini request timed out/);
    expect(seen?.aborted).toBe(true);
  });

  it("a caller that stops is not kept waiting by a client that ignores the signal, nor is its process by the timer", async () => {
    const before = process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const stop = new AbortController();
    const reply = withTimeout(() => new Promise<never>(() => undefined), 100_000, "x", stop.signal);
    stop.abort();
    await expect(reply).rejects.toThrow("Stopped by the caller.");
    expect(process.getActiveResourcesInfo().filter((r) => r === "Timeout").length).toBeLessThanOrEqual(before);
  });

  it("passes a live signal through to a request that finishes in time", async () => {
    let seen: AbortSignal | undefined;
    expect(await withTimeout(async (signal) => { seen = signal; return "ok"; }, 1000, "x")).toBe("ok");
    expect(seen?.aborted).toBe(false);
  });

  it.each([
    ["429 RESOURCE_EXHAUSTED. Please retry in 31.5s.", 31_500],
    ['{"error":{"details":[{"retryDelay":"12s"}]}}', 12_000],
    ["503 UNAVAILABLE", undefined],
  ])("reads the provider's retry hint from %j", (message, ms) => {
    expect(retryAfterMs(new Error(message))).toBe(ms);
  });
});

describe("providerMessage", () => {
  it("pulls the one useful sentence out of a JSON error body", () => {
    const body = JSON.stringify({ error: { code: 429, message: "You exceeded your current quota, please check your plan and billing details. For more information, see https://ai.google.dev.", details: [{ retryDelay: "17512s" }] } });
    expect(providerMessage(new Error(body))).toBe("You exceeded your current quota, please check your plan and billing details.");
  });

  it("keeps a plain message to its first sentence", () => {
    expect(providerMessage(new Error("401 Incorrect API key provided: sk-..... You can find your API key at https://x.test."))).toBe("401 Incorrect API key provided: sk-.....");
    expect(providerMessage("fetch failed")).toBe("fetch failed");
  });
});
