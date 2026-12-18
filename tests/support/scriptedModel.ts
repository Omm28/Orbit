// ──────────────────────────────────────────────────
//  A fake LLM for end-to-end tests. Each step is a function that gets the
//  prompt Orbit sent and returns the reply, so a test can look up the
//  orbitId Orbit assigned to an element and act on it, just as a model would.
// ──────────────────────────────────────────────────

import { ChatMessage } from "../../src/types";
import { LLMClient, LLMReply } from "../../src/llm/LLMClient";

export type ScriptStep = (prompt: string) => string | object;

export interface ScriptedModel extends LLMClient {
  /** The user prompt of every call, in order. */
  prompts: string[];
  /** How many images each call carried. */
  imageCounts: number[];
}

export function scriptedModel(steps: ScriptStep[]): ScriptedModel {
  const prompts: string[] = [];
  const imageCounts: number[] = [];
  return {
    prompts,
    imageCounts,
    pricePer1M: { input: 0, output: 0 },
    async chat(messages: ChatMessage[]): Promise<LLMReply> {
      const prompt = messages[messages.length - 1].content;
      prompts.push(prompt);
      imageCounts.push(messages.reduce((n, m) => n + (m.images?.length ?? 0), 0));
      const step = steps.shift();
      if (!step) throw new Error(`Scripted model ran out of replies after ${prompts.length - 1} call(s)`);
      // Like a real model, a step sees the whole conversation: during a
      // repair round the element list is in an earlier message.
      const conversation = messages.filter((m) => m.role === "user").map((m) => m.content).join("\n");
      const reply = step(conversation);
      // No usage: a scripted reply has no real token count, so the run's
      // total is estimated and shown as such ("~").
      return { text: typeof reply === "string" ? reply : JSON.stringify(reply) };
    },
  };
}

/** Finds the orbitId of the element line in the prompt that contains needle, e.g. 'id="next-btn"'. */
export function idOf(prompt: string, needle: string): number {
  const line = prompt.split("\n").find((l) => /^\[\d+\] </.test(l) && l.includes(needle));
  if (!line) throw new Error(`No element matching ${needle} in prompt:\n${prompt}`);
  return Number(line.match(/^\[(\d+)\]/)![1]);
}

/** Shorthand for a reply with one action. */
export const act = (action: object, subtasks: object[] = []) => ({ subtasks, actions: [action] });
