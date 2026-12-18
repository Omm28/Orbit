import { afterEach, describe, expect, it } from "vitest";
import { Secrets, maskActive } from "../../src/agent/secrets";

describe("Secrets", () => {
  afterEach(() => { delete process.env.ORBIT_TEST_PW; });

  it("fills a placeholder the task names, from the environment", () => {
    process.env.ORBIT_TEST_PW = "hunter2";
    const secrets = Secrets.fromTask("Log in with {{secret:ORBIT_TEST_PW}}");
    expect(secrets.fill("{{secret:ORBIT_TEST_PW}}")).toBe("hunter2");
    expect(secrets.fill("plain text")).toBe("plain text");
  });

  it("refuses a placeholder the task does not name, so a page cannot ask for another secret", () => {
    process.env.ORBIT_TEST_PW = "hunter2";
    const secrets = Secrets.fromTask("Log in with {{secret:ORBIT_TEST_PW}}");
    expect(() => secrets.fill("{{secret:GEMINI_API_KEY}}")).toThrow(/not named in the task/);
  });

  it("fails before the run when a named secret is not set", () => {
    expect(() => Secrets.fromTask("Log in with {{secret:ORBIT_TEST_PW}}")).toThrow(/ORBIT_TEST_PW is not set/);
  });

  it("masks the value wherever it appears", () => {
    process.env.ORBIT_TEST_PW = "hunter2";
    const secrets = Secrets.fromTask("{{secret:ORBIT_TEST_PW}}");
    expect(secrets.mask("Signed in with hunter2, hunter2!")).toBe("Signed in with ••••••, ••••••!");
    expect(Secrets.none().mask("hunter2")).toBe("hunter2");
  });

  it("refuses a value too short to mask without wrecking the page text", () => {
    for (const value of ["admin", "\t\t\t\t\t\t\t"]) {
      process.env.ORBIT_TEST_PW = value;
      expect(() => Secrets.fromTask("{{secret:ORBIT_TEST_PW}}")).toThrow(/shorter than 6/);
    }
  });

  it("masks the value as a URL carries it, too", () => {
    process.env.ORBIT_TEST_PW = "Super Secret!";
    const secrets = Secrets.fromTask("{{secret:ORBIT_TEST_PW}}");
    for (const url of ["https://a.test/?p=Super+Secret%21", "https://a.test/?p=Super%20Secret!", "https://a.test/?p=Super%20Secret%21"]) {
      expect(secrets.mask(url)).toBe("https://a.test/?p=••••••");
    }
  });

  it("masks every string in a result, and what the model is sent", async () => {
    process.env.ORBIT_TEST_PW = "hunter2-secret";
    const secrets = Secrets.fromTask("{{secret:ORBIT_TEST_PW}}");
    expect(secrets.maskDeep({ a: ["x hunter2-secret"], b: { c: "hunter2-secret" }, n: 1 })).toEqual({ a: ["x ••••••"], b: { c: "••••••" }, n: 1 });

    const sent: string[] = [];
    const client = secrets.maskingClient({ chat: async (messages) => { sent.push(...messages.map((m) => m.content)); return { text: "" }; } });
    await client.chat([{ role: "user", content: "the page says hunter2-secret" }]);
    expect(sent).toEqual(["the page says ••••••"]);
  });

  it("masks the terminal only while its run is going", () => {
    process.env.ORBIT_TEST_PW = "hunter2-secret";
    const deactivate = Secrets.fromTask("{{secret:ORBIT_TEST_PW}}").activate();
    expect(maskActive("blocked: /checkout?p=hunter2-secret")).toBe("blocked: /checkout?p=••••••");
    deactivate();
    expect(maskActive("hunter2-secret")).toBe("hunter2-secret");
  });
});
