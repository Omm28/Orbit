import { afterEach, describe, expect, it } from "vitest";
import { Secrets, maskActive } from "../../src/agent/secrets";

describe("Secrets", () => {
  afterEach(() => { delete process.env.ORBIT_TEST_PW; });

  it.each(["GEMINI_API_KEY", "OPENAI_API_KEY", "PHOENIX_API_KEY", "OTEL_EXPORTER_OTLP_HEADERS", "LLM_PROVIDER"])(
    "refuses {{secret:%s}}: it is Orbit's own key or setting, even when set", (name) => {
      process.env[name] = "a-value-long-enough";
      try {
        expect(() => Secrets.fromTask(`Type {{secret:${name}}} into the box`)).toThrow(/refused.*own settings or keys/);
      } finally {
        delete process.env[name];
      }
    });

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

  it("masks a secret inside a URL however its characters were encoded", () => {
    process.env.ORBIT_TEST_PW = `Kq7"zW\\x9L'm!`;
    const secrets = Secrets.fromTask("{{secret:ORBIT_TEST_PW}}");
    // Chromium's query encoding: " and ' encoded, ! and \ left as they are.
    expect(secrets.mask(`blocked https://a.test/checkout?code=Kq7%22zW\\x9L%27m!&next=1`)).toBe("blocked https://a.test/checkout?code=••••••&next=1");
    expect(secrets.mask(`"Kq7\\"zW\\\\x9L'm!"`)).toBe(`"••••••"`); // JSON-escaped
  });

  it("masks a secret that contains another one whole", () => {
    process.env.ORBIT_TEST_PW = "hunter22";
    process.env.ORBIT_TEST_PW2 = "hunter22-admin";
    const secrets = Secrets.fromTask("{{secret:ORBIT_TEST_PW}} {{secret:ORBIT_TEST_PW2}}");
    delete process.env.ORBIT_TEST_PW2;
    expect(secrets.mask("x hunter22-admin y hunter22")).toBe("x •••••• y ••••••");
  });

  it.each([
    ["it's:a pass1", "http://a.test/s?q=it%27s:a%20pass1&n=2"],
    ["pa ss/word'1", "http://a.test/s?q=pa%20ss/word%271#top"],
    [`Kq7"zW:x9L'm!`, "http://a.test/s?q=Kq7%22zW:x9L%27m!"],
  ])("masks %j even when a / or : splits it inside the URL", (value, url) => {
    process.env.ORBIT_TEST_PW = value;
    const masked = Secrets.fromTask("{{secret:ORBIT_TEST_PW}}").mask(`opened ${url}`);
    expect(masked).toMatch(/^opened http:\/\/a\.test\/s\?q=••••••/);
    expect(masked).not.toMatch(/pass1|word|x9L/);
  });

  it("masks a later secret even after a broken escape earlier in the URL", () => {
    process.env.ORBIT_TEST_PW = "it's!pass1";
    const secrets = Secrets.fromTask("{{secret:ORBIT_TEST_PW}}");
    expect(secrets.mask("https://a.test/s?discount=50%&caf%E9=1&q=it%27s!pass1&n=2"))
      .toBe("https://a.test/s?discount=50%&caf%E9=1&q=••••••&n=2");
  });

  it.each([1, 3, 8])("masks exactly the secret after %i encoded emoji earlier in the text", (n) => {
    process.env.ORBIT_TEST_PW = "it's!pass1";
    const secrets = Secrets.fromTask("{{secret:ORBIT_TEST_PW}}");
    const emoji = "%F0%9F%8E%89".repeat(n);
    expect(secrets.mask(`opened https://shop.test/${emoji}/login?pw=it%27s!pass1&n=2`))
      .toBe(`opened https://shop.test/${emoji}/login?pw=••••••&n=2`);
  });

  it("masks a secret inside a URL that is itself inside a URL's query", () => {
    process.env.ORBIT_TEST_PW = "it's!pass1";
    const secrets = Secrets.fromTask("{{secret:ORBIT_TEST_PW}}");
    expect(secrets.mask("https://a.test/sso?next=%2Flogin%3Fpw%3Dit%2527s%2521pass1&x=1"))
      .toBe("https://a.test/sso?next=%2Flogin%3Fpw%3D••••••&x=1");
  });

  it("masks a form-encoded value with spaces inside another URL's query", () => {
    process.env.ORBIT_TEST_PW = "pa ss word";
    const secrets = Secrets.fromTask("{{secret:ORBIT_TEST_PW}}");
    expect(secrets.mask("https://a.test/sso?next=%2Flogin%3Fpw%3Dpa%2Bss%2Bword")).not.toContain("ss%2Bword");
  });

  it("masks a value that itself contains an escape", () => {
    process.env.ORBIT_TEST_PW = "pw%2Fx's1";
    const secrets = Secrets.fromTask("{{secret:ORBIT_TEST_PW}}");
    expect(secrets.mask("https://a.test/?q=pw%2Fx%27s1&n=2")).toBe("https://a.test/?q=••••••&n=2");
  });

  it("does nothing, quickly, when there are no secrets", () => {
    const text = "a+b%20c ".repeat(20000);
    expect(Secrets.none().mask(text)).toBe(text);
  });
});
