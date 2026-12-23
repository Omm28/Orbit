import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect } from "vitest";
import { DEFAULT_POLICY, checkPolicy, loadPolicy } from "../../src/agent/Policy";
import { Guardrails } from "../../src/agent/Guardrails";

function writeTemp(contents: string): string {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "orbit-policy-")), "policy.json");
  fs.writeFileSync(file, contents);
  return file;
}

describe("loadPolicy", () => {
  it("returns the defaults when there is no policy file at the default location", () => {
    const before = process.env.ORBIT_POLICY;
    delete process.env.ORBIT_POLICY;
    try {
      expect(loadPolicy(undefined, path.join(os.tmpdir(), "does-not-exist.json"))).toEqual(DEFAULT_POLICY);
    } finally {
      if (before !== undefined) process.env.ORBIT_POLICY = before;
    }
  });

  it("fails when a policy file passed in does not exist", () => {
    expect(() => loadPolicy(path.join(os.tmpdir(), "does-not-exist.json"))).toThrow(/Safety policy file not found/);
  });

  it("fails when ORBIT_POLICY names a file that does not exist, instead of falling back to the defaults", () => {
    const before = process.env.ORBIT_POLICY;
    process.env.ORBIT_POLICY = path.join(os.tmpdir(), "does-not-exist.json");
    try {
      expect(() => loadPolicy()).toThrow(/not found: .*does-not-exist\.json \(from ORBIT_POLICY\)/);
    } finally {
      if (before === undefined) delete process.env.ORBIT_POLICY; else process.env.ORBIT_POLICY = before;
    }
  });

  it("adds the file's lists to the defaults, so allowing a site keeps every default risky keyword", () => {
    const policy = loadPolicy(writeTemp(JSON.stringify({ allowedDomains: ["instagram.com"], riskyKeywords: ["wire funds"] })));
    expect(policy.allowedDomains).toEqual([...DEFAULT_POLICY.allowedDomains, "instagram.com"]);
    expect(policy.riskyKeywords).toEqual([...DEFAULT_POLICY.riskyKeywords, "wire funds"]);
  });

  it("uses only the file's lists with replaceDefaults", () => {
    const policy = loadPolicy(writeTemp(JSON.stringify({ allowedDomains: ["instagram.com"], replaceDefaults: true })));
    expect(policy.allowedDomains).toEqual(["instagram.com"]);
    expect(policy.riskyKeywords).toEqual(DEFAULT_POLICY.riskyKeywords);
  });

  it("rejects unknown fields, so a typo cannot silently do nothing", () => {
    expect(() => loadPolicy(writeTemp(JSON.stringify({ allowDomains: ["x.com"] })))).toThrow(/Invalid safety policy/);
  });

  it("does not allow file:// pages by default", () => {
    expect(DEFAULT_POLICY.allowFileUrls).toBe(false);
  });

  it("rejects a file with the wrong shape", () => {
    expect(() => loadPolicy(writeTemp(JSON.stringify({ allowedDomains: "github.com" })))).toThrow(/Invalid safety policy/);
  });

  it("rejects invalid JSON", () => {
    expect(() => loadPolicy(writeTemp("{ not json"))).toThrow(/Could not parse/);
  });
});

it("a loaded policy is a copy: changing it leaves the defaults alone", () => {
  const loaded = loadPolicy(undefined, "no-such-policy.json");
  loaded.allowedDomains.push("evil.test");
  expect(DEFAULT_POLICY.allowedDomains).not.toContain("evil.test");
});

it("a policy made in code that lacks a list is refused by name, not deep inside a run", () => {
  expect(() => checkPolicy({ allowedDomains: ["a.test"] } as never)).toThrow(/Invalid safety policy: .*riskyKeywords/);
  const { requests, allowRequests, ...older } = DEFAULT_POLICY;
  expect(checkPolicy(older)).toEqual(older);
});

it.each(["http://127.0.0.1:5000/shop", "127.0.0.1:5000", "127.0.0.1"])("an allowed domain written as %s means the host", (domain) => {
  const guard = new Guardrails({ ...DEFAULT_POLICY, allowedDomains: [domain] });
  expect(guard.checkNavigationUrl("http://127.0.0.1:5000/x").allowed).toBe(true);
  expect(guard.checkNavigationUrl("http://127.0.0.2/x").allowed).toBe(false);
});

describe("Guardrails with a custom policy", () => {
  it("allows a domain added by the policy and its subdomains", () => {
    const g = new Guardrails({ ...DEFAULT_POLICY, allowedDomains: ["instagram.com"] });
    const snap = { url: "about:blank", title: "", elements: [] };
    expect(g.check({ action: "navigate", url: "https://www.instagram.com/" }, snap).allowed).toBe(true);
    expect(g.check({ action: "navigate", url: "https://github.com/" }, snap).allowed).toBe(false);
  });

  it("blocks file:// URLs when allowFileUrls is false", () => {
    const g = new Guardrails({ ...DEFAULT_POLICY, allowFileUrls: false });
    const r = g.check({ action: "navigate", url: "file:///etc/passwd" }, { url: "about:blank", title: "", elements: [] });
    expect(r.allowed).toBe(false);
  });
});
