import { describe, expect, it } from "vitest";
import { z } from "zod";
import { compileOutputSchema } from "../../src/agent/OutputSchema";
import { buildUserMessage } from "../../src/agent/Planner";

const productSchema = {
  type: "object",
  properties: { name: { type: "string" }, price: { type: "number" } },
  required: ["name", "price"],
};

describe("compileOutputSchema", () => {
  const check = compileOutputSchema(productSchema);

  it("accepts data that matches", () => {
    expect(check({ name: "Laptop", price: 1299 })).toEqual({ ok: true });
  });

  it("explains what is wrong, by field", () => {
    const r = check({ name: "Laptop", price: "1,299" });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.problem).toMatch(/price: .*expected number/);
  });

  it("requires data when a schema is set", () => {
    const r = check(undefined);
    expect(!r.ok && r.problem).toMatch(/must include "data"/);
  });

  it("rejects a schema it cannot use, up front", () => {
    expect(() => compileOutputSchema({ type: "banana" })).toThrow(/Invalid output schema/);
  });

  it("works with a Zod schema converted to JSON Schema", () => {
    const fromZod = compileOutputSchema(z.toJSONSchema(z.object({ items: z.array(z.string()).min(1) })));
    expect(fromZod({ items: ["a"] }).ok).toBe(true);
    expect(fromZod({ items: [] }).ok).toBe(false);
  });
});

describe("prompt", () => {
  it("shows the output schema right after the objective", () => {
    const msg = buildUserMessage(
      "Get the laptop",
      { url: "https://x.test", title: "", elements: [] },
      [],
      { objective: "Get the laptop", visitedUrls: [], screenshotPaths: [], stepCount: 1, outputSchema: productSchema },
      [],
    );
    expect(msg).toMatch(/^OBJECTIVE: Get the laptop\n\nOUTPUT SCHEMA .*\n\{"type":"object"/);
  });
});
