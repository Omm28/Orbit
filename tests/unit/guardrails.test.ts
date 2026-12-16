import { describe, it, expect } from "vitest";
import { Guardrails, normalizeWords } from "../../src/agent/Guardrails";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { PageSnapshot } from "../../src/types";

const snapshot: PageSnapshot = {
  url: "https://www.google.com",
  title: "Google",
  elements: [
    { orbitId: 0, tag: "button", text: "Search", ariaLabel: "Search Google", visible: true, enabled: true },
    {
      orbitId: 1, tag: "a", text: "Delete Account Now", ariaLabel: "Settings link",
      href: "https://www.google.com/delete-account", visible: true, enabled: true,
    },
    { orbitId: 2, tag: "button", text: "Checkout and purchase", visible: true, enabled: true },
    // Icon-only button: nothing readable for the pre-action check to match.
    { orbitId: 3, tag: "button", text: "", visible: true, enabled: true },
  ],
};

const guardrails = new Guardrails(DEFAULT_POLICY);

const after = (url: string, textContent = ""): PageSnapshot => ({ url, title: "", elements: [], textContent });

describe("Guardrails.check (pre-action)", () => {
  it("allows navigation to an allowlisted domain", () => {
    expect(guardrails.check({ action: "navigate", url: "https://en.wikipedia.org" }, snapshot).allowed).toBe(true);
  });

  it("blocks navigation to a domain that is not allowlisted", () => {
    const r = guardrails.check({ action: "navigate", url: "https://malicious-website.org" }, snapshot);
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/blocked by safety policy/);
  });

  it("allows file:// URLs used by the local eval pages", () => {
    const url = "file:///C:/Orbit/tests/evals/mock_pages/signup.html";
    expect(guardrails.check({ action: "navigate", url }, snapshot).allowed).toBe(true);
  });

  it("allows a click on a harmless element", () => {
    expect(guardrails.check({ action: "click", orbitId: 0 }, snapshot).allowed).toBe(true);
  });

  it.each([
    [1, "delete account"],
    [2, "purchase"],
  ])("blocks a click on element %i (keyword %s)", (orbitId, keyword) => {
    const r = guardrails.check({ action: "click", orbitId }, snapshot);
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain(`matched keyword: "${keyword}"`);
  });

  it("lets an icon-only button through (the post-action check covers it)", () => {
    expect(guardrails.check({ action: "click", orbitId: 3 }, snapshot).allowed).toBe(true);
  });
});

describe("Guardrails.checkPostAction", () => {
  const click = { action: "click" as const, orbitId: 3 };

  it("passes a harmless resulting page", () => {
    const r = guardrails.checkPostAction(click, after("https://www.google.com/search?q=ts", "TypeScript"));
    expect(r.allowed).toBe(true);
  });

  it.each([
    "https://github.com/checkout/step2",
    "https://www.google.com/account/delete",
  ])("flags a risky resulting URL: %s", (url) => {
    const r = guardrails.checkPostAction(click, after(url));
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/risky path pattern/);
  });

  it("flags a resulting page on a domain outside the allowlist (e.g. after a redirect)", () => {
    const r = guardrails.checkPostAction(click, after("https://shop.example.com/"));
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/blocked by safety policy/);
  });

  it("flags a confirmation phrase in the page text", () => {
    const r = guardrails.checkPostAction(click, after("https://www.google.com/done", "Order confirmed, thank you."));
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/risky confirmation phrase/);
  });

  it("skips non-interaction actions such as scroll", () => {
    const r = guardrails.checkPostAction(
      { action: "scroll", direction: "down", amount: 300 },
      after("https://shop.example.com/checkout", "order confirmed"),
    );
    expect(r.allowed).toBe(true);
  });
});

describe("whole-word keyword matching", () => {
  const el = (orbitId: number, fields: Record<string, string>) =>
    ({ orbitId, tag: "button", visible: true, enabled: true, ...fields });

  const page: PageSnapshot = {
    url: "https://github.com",
    title: "",
    elements: [
      el(0, { text: "Sort order" }),
      el(1, { text: "Change border colour", id: "sortOrderSelect" }),
      el(2, { text: "Display settings" }),
      el(3, { text: "My orders" }),
      el(4, { text: "", id: "deleteAccountBtn" }),
      el(5, { text: "Place order" }),
      el(6, { text: "", name: "credit_card_number" }),
      el(7, { text: "Proceed to payment" }),
    ],
  };

  it.each([0, 1, 2, 3])("does not block harmless element %i", (orbitId) => {
    expect(guardrails.check({ action: "click", orbitId }, page).allowed).toBe(true);
  });

  it.each([
    [4, "delete account"],
    [5, "place order"],
    [6, "credit card"],
    [7, "payment"],
  ])("blocks element %i (%s)", (orbitId, keyword) => {
    const r = guardrails.check({ action: "click", orbitId }, page);
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain(`"${keyword}"`);
  });

  it("normalizes camelCase, kebab-case and URLs into words", () => {
    expect(normalizeWords("deleteAccountBtn")).toBe("delete account btn");
    expect(normalizeWords("https://x.com/delete-account")).toBe("https x com delete account");
  });
});
