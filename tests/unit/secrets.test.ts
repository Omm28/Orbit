import { afterEach, describe, expect, it } from "vitest";
import { Secrets } from "../../src/agent/secrets";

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
    process.env.ORBIT_TEST_PW = "123";
    expect(() => Secrets.fromTask("{{secret:ORBIT_TEST_PW}}")).toThrow(/shorter than 4/);
  });
});
