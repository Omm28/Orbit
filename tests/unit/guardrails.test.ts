import { describe, it, expect } from "vitest";
import { Guardrails, normalizeWords } from "../../src/agent/Guardrails";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { TEST_POLICY } from "../support/policy";
import { PageSnapshot } from "../../src/types";

const snapshot: PageSnapshot = {
  url: "https://www.google.com",
  title: "Google",
  elements: [
    { orbitId: 0, tag: "button", text: "Search", ariaLabel: "Search Google", enabled: true },
    {
      orbitId: 1, tag: "a", text: "Delete Account Now", ariaLabel: "Settings link",
      href: "https://www.google.com/delete-account", enabled: true,
    },
    { orbitId: 2, tag: "button", text: "Checkout and purchase", enabled: true },
    // Icon-only button: nothing readable for the pre-action check to match.
    { orbitId: 3, tag: "button", text: "", enabled: true },
  ],
};

const guardrails = new Guardrails(DEFAULT_POLICY);

const after = (url: string, textContent = ""): PageSnapshot => ({ url, title: "", elements: [], textContent });

describe("Guardrails.check: Enter submits the form", () => {
  const field = (formSubmits: PageSnapshot["elements"][number]["formSubmits"]): PageSnapshot => ({
    url: "https://www.google.com/", title: "",
    elements: [{ orbitId: 0, tag: "input", name: "card", enabled: true, formSubmits }],
  });
  const press = (key: string) => ({ action: "press" as const, orbitId: 0, key });

  it("blocks Enter in a field whose form has a risky submit button", () => {
    const r = guardrails.check(press("Enter"), field([{ text: "Place order" }]));
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/Enter would submit a form.*"place order"/);
  });

  it("blocks Enter when the form posts to a risky address", () => {
    expect(guardrails.check(press("Enter"), field([{ text: "Go" }, { href: "https://www.google.com/checkout/pay" }])).allowed).toBe(false);
  });

  it("allows Enter in a harmless form, and other keys in a risky one", () => {
    expect(guardrails.check(press("Enter"), field([{ text: "Search" }])).allowed).toBe(true);
    expect(guardrails.check(press("Tab"), field([{ text: "Place order" }])).allowed).toBe(true);
  });
});

describe("Guardrails.check: the default list covers sending money, donating and deleting", () => {
  it.each(["Transfer $500", "Send money", "Donate", "Donate now", "Submit order", "Remove my account", "Delete repository"])(
    "blocks a button that says %s", (label) => {
      const page: PageSnapshot = { url: "https://github.com/", title: "", elements: [{ orbitId: 0, tag: "button", text: label, enabled: true }] };
      expect(guardrails.check({ action: "click", orbitId: 0 }, page).allowed).toBe(false);
    });

  it.each(["Transferred files", "Donation history", "Remove filter"])("leaves a button that says %s alone", (label) => {
    const page: PageSnapshot = { url: "https://github.com/", title: "", elements: [{ orbitId: 0, tag: "button", text: label, enabled: true }] };
    expect(guardrails.check({ action: "click", orbitId: 0 }, page).allowed).toBe(true);
  });
});

describe("Guardrails.check (pre-action)", () => {
  it("allows navigation to an allowlisted domain", () => {
    expect(guardrails.check({ action: "navigate", url: "https://en.wikipedia.org" }, snapshot).allowed).toBe(true);
  });

  it("blocks navigation to a domain that is not allowlisted", () => {
    const r = guardrails.check({ action: "navigate", url: "https://malicious-website.org" }, snapshot);
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/blocked by safety policy/);
  });

  it("names the most specific keyword that matched", () => {
    const page: PageSnapshot = { url: "https://x.test/", title: "", elements: [{ orbitId: 0, tag: "button", text: "Buy now", enabled: true }] };
    const r = guardrails.check({ action: "click", orbitId: 0 }, page);
    expect(r.reason).toContain('the risky keyword "buy now"');
  });

  it("allows file:// URLs only when the policy turns them on", () => {
    const url = "file:///C:/Orbit/tests/evals/mock_pages/signup.html";
    expect(guardrails.check({ action: "navigate", url }, snapshot).allowed).toBe(false);
    expect(new Guardrails(TEST_POLICY).check({ action: "navigate", url }, snapshot).allowed).toBe(true);
  });

  it("blocks an action on an element it cannot see, instead of letting it through", () => {
    const r = guardrails.check({ action: "click", orbitId: 999 }, snapshot);
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/\[999\] is not on the page/);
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
    expect(r.reason).toContain(`risky keyword "${keyword}"`);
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
    expect(r.reason).toMatch(/matches the risky URL pattern "/);
  });

  it("flags a resulting page on a domain outside the allowlist (e.g. after a redirect)", () => {
    const r = guardrails.checkPostAction(click, after("https://shop.example.com/"));
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/blocked by safety policy/);
  });

  it("flags a confirmation phrase in the page text", () => {
    const r = guardrails.checkPostAction(click, after("https://www.google.com/done", "Order confirmed, thank you."));
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/The page now says "order confirmed"/);
  });

  it("ignores a phrase the page already showed before the action", () => {
    const before = after("https://www.google.com/help", "FAQ: what happens when your order placed email arrives?");
    const r = guardrails.checkPostAction(click, { ...before }, { before });
    expect(r.allowed).toBe(true);
  });

  it("flags a phrase that appears again after the action, even if the page mentioned it before", () => {
    const before = after("https://www.google.com/help", "FAQ: order placed emails");
    const r = guardrails.checkPostAction(click, after(before.url, "FAQ: order placed emails. Order placed!"), { before });
    expect(r.allowed).toBe(false);
  });

  it("compares with the previous page only when the action stayed on the same URL", () => {
    const before = after("https://www.google.com/a", "order placed");
    const r = guardrails.checkPostAction(click, after("https://www.google.com/b", "order placed"), { before });
    expect(r.allowed).toBe(false);
  });

  it("does not flag Chrome's error page, where a blocked navigation leaves the tab", () => {
    const r = guardrails.checkPostAction({ action: "goBack" }, after("chrome-error://chromewebdata/"));
    expect(r.allowed).toBe(true);
  });

  it("still flags other non-web protocols", () => {
    expect(guardrails.checkPostAction(click, after("javascript:alert(1)")).allowed).toBe(false);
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
    ({ orbitId, tag: "button", enabled: true, ...fields });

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

describe("audit hardening", () => {
  const el = (extra: Record<string, string>) => ({ text: undefined, ariaLabel: undefined, placeholder: undefined, id: undefined, name: undefined, href: undefined, ...extra });

  it("checks an input's value, which is all a submit input shows", () => {
    expect(guardrails.checkElement(el({ value: "Place order" })).allowed).toBe(false);
    expect(guardrails.checkElement(el({ title: "Delete account" })).allowed).toBe(false);
  });

  it("matches multi-word keywords with a couple of words in between", () => {
    expect(guardrails.checkElement(el({ text: "Place your order" })).allowed).toBe(false);
    expect(guardrails.checkElement(el({ text: "Delete my account" })).allowed).toBe(false);
    expect(guardrails.checkElement(el({ text: "Place a lot of things in your order history" })).allowed).toBe(true);
  });

  it("sees a risky word late in a long label", () => {
    expect(guardrails.checkElement(el({ text: "x ".repeat(100) + "buy now" })).allowed).toBe(false);
  });

  it("decodes percent-encoded URLs before matching risky paths", () => {
    expect(guardrails.checkNavigationUrl("https://github.com/%63heckout").allowed).toBe(false);
    expect(guardrails.checkNavigationUrl("https://github.com/%2563heckout").allowed).toBe(false);
    expect(guardrails.checkElement(el({ href: "https://github.com/delete%2Daccount" })).allowed).toBe(false);
    expect(guardrails.checkNavigationUrl("https://github.com/%E0%A4%A").allowed).toBe(true);
  });

  it("does not allow pages on hosting platforms or local services by default", () => {
    for (const url of ["https://attacker.herokuapp.com/?d=secret", "https://sites.google.com/view/x", "http://localhost:8080/admin", "http://127.0.0.1/"]) {
      expect(guardrails.checkNavigationUrl(url).allowed, url).toBe(false);
    }
    expect(guardrails.checkNavigationUrl("https://the-internet.herokuapp.com/dropdown").allowed).toBe(true);
  });

  it("allows a subdomain of an allowed site, not a different site whose name ends the same way", () => {
    const g = new Guardrails({ ...DEFAULT_POLICY, allowedDomains: ["github.com"] });
    expect(g.checkNavigationUrl("https://gist.github.com/x").allowed).toBe(true);
    for (const url of ["https://evilgithub.com/x", "https://notgithub.com/", "https://github.com.evil.test/", "https://evil.test/github.com"]) {
      expect(g.checkNavigationUrl(url).allowed, url).toBe(false);
    }
  });

  it("matches policy domains case-insensitively", () => {
    const g = new Guardrails({ ...DEFAULT_POLICY, allowedDomains: ["GitHub.com"] });
    expect(g.checkNavigationUrl("https://github.com/x").allowed).toBe(true);
  });
});

describe("post-action check coverage", () => {
  it("uses all page text when present, not only the viewport", () => {
    const snap = { url: "https://github.com/x", title: "", elements: [], textContent: "Welcome", pageText: "Welcome ... Order confirmed" };
    expect(guardrails.checkPostAction({ action: "click", orbitId: 0 }, snap).allowed).toBe(false);
  });

  it("checks navigation-like actions too, but not passive ones", () => {
    const bad = { url: "https://github.com/checkout", title: "", elements: [] };
    for (const action of [{ action: "goBack" }, { action: "hover", orbitId: 1 }, { action: "switchTab", tabId: 1 }] as const) {
      expect(guardrails.checkPostAction(action as any, bad).allowed, action.action).toBe(false);
    }
    expect(guardrails.checkPostAction({ action: "scroll", direction: "down", amount: 100 }, bad).allowed).toBe(true);
  });
});

describe("secrets in guardrail reasons", () => {
  it("masks page text before cutting it short, so no piece of a secret is quoted", () => {
    const secret = "hunter2-secret-token";
    const mask = (t: string) => t.split(secret).join("••••••");
    const page: PageSnapshot = { url: "https://en.wikipedia.org", title: "", elements: [
      { orbitId: 0, tag: "button", text: `Delete account: confirm with your API token ${secret}`, enabled: true },
    ] };
    const r = new Guardrails(TEST_POLICY, mask).check({ action: "click", orbitId: 0 }, page);
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain("••••••");
    expect(r.reason).not.toContain("hunter");
  });
});
