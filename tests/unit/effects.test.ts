import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { EffectRules, OutgoingRequest, Phase, classify, describeRequest, readFields } from "../../src/guard/effects";

const json = (method: string, url: string, body?: unknown): OutgoingRequest =>
  ({ method, url: url.startsWith("http") ? url : `https://shop.test${url}`, body: body === undefined ? null : JSON.stringify(body), contentType: "application/json" });
const form = (url: string, body: string): OutgoingRequest =>
  ({ method: "POST", url: `https://shop.test${url}`, body, contentType: "application/x-www-form-urlencoded" });
const rules: EffectRules = { mode: "ask", riskyKeywords: DEFAULT_POLICY.riskyKeywords };
const verdict = (r: OutgoingRequest, phase: Phase = "input", extra: EffectRules = {}) => {
  const v = classify(r, phase, { ...rules, ...extra });
  return v.hold ? v.kind : "pass";
};

describe("classify: what is held", () => {
  it.each<[string, OutgoingRequest, string]>([
    ["an order",                 json("POST", "/api/orders", { item: "Aero 13" }), "order"],
    ["a checkout",               form("/checkout", "item=aero-13"), "order"],
    ["ordering what is in the cart", json("POST", "/cart/checkout"), "order"],
    ["a camelCase path",         json("POST", "/api/placeOrder"), "order"],
    ["an encoded path",          json("POST", "/api/%6frders"), "order"],
    ["a payment",                json("POST", "https://api.stripe.com/v1/payment_intents"), "payment"],
    ["card details to a plain address", json("POST", "/api/v2/submit", { cardNumber: "4242" }), "payment"],
    ["a DELETE",                 json("DELETE", "/api/items/3"), "deletion"],
    ["Rails' hidden _method",    form("/projects/3", "_method=delete&authenticity_token=x"), "deletion"],
    ["an operation in the body", json("POST", "/rpc", { action: "placeOrder" }), "order"],
    ["an operation in the query", json("POST", "/index.php?action=delete_account"), "deletion"],
    ["an operation behind a harmless address", json("POST", "/search", { operation: "checkout" }), "order"],
    ["a GraphQL mutation",       json("POST", "/graphql", { query: "mutation Go($id: ID!) { placeOrder(id: $id) { id } }" }), "order"],
    ["a mutation in a batch",    json("POST", "/graphql", [{ query: "query A { me { id } }" }, { query: "mutation { deleteRepo(id: 1) { ok } }" }]), "deletion"],
    ["an OAuth grant",           form("/oauth/authorize", "scope=repo"), "permission"],
    ["a message",                json("POST", "/api/messages/send", { to: "a@b.c" }), "message"],
    ["anything not known to be harmless", json("POST", "/api/v1/x7", { a: 1 }), "change"],
    ["a body that cannot be read", { method: "POST", url: "https://shop.test/x7", body: null, unreadable: true }, "change"],
  ])("%s", (_name, request, kind) => expect(verdict(request)).toBe(kind));
});

describe("classify: what goes through", () => {
  it.each<[string, OutgoingRequest]>([
    ["a GET",                       json("GET", "/orders")],
    ["a search",                    json("POST", "/api/search", { q: "buy laptop" })],
    ["a search among orders",       json("POST", "/api/orders/search", { q: "aero" })],
    ["signing in",                  form("/login", "username=tom&password=x")],
    ["adding to the cart",          json("POST", "/cart/add", { sku: "aero-13", qty: 1 })],
    ["taking out of the cart",      json("DELETE", "/api/cart/items/3")],
    ["a GraphQL query",             json("POST", "/graphql", { query: "query Orders { orders { id } }" })],
    ["a shorthand GraphQL query",   json("POST", "/graphql", { query: "{ me { id } }" })],
    ["analytics named after a sale", json("POST", "https://www.google-analytics.com/g/collect?en=purchase")],
    ["first-party usage data",      json("POST", "/telemetry", { event: "click" })],
  ])("%s", (_name, request) => expect(verdict(request)).toBe("pass"));

  it("an unknown request a page sends while loading, but not an order", () => {
    expect(verdict(json("POST", "/api/bootstrap", {}), "load")).toBe("pass");
    expect(verdict(json("POST", "/api/orders", {}), "load")).toBe("order");
  });

  it("what the policy says", () => {
    expect(verdict(json("POST", "/api/v1/x7"), "input", { mode: "risky" })).toBe("pass");
    expect(verdict(json("POST", "/api/orders"), "input", { mode: "risky" })).toBe("order");
    expect(verdict(json("POST", "/api/orders"), "input", { mode: "off" })).toBe("pass");
    expect(verdict(json("POST", "/api/v1/x7"), "input", { allowRequests: ["^POST https://shop\\.test/api/v1/"] })).toBe("pass");
  });

  it("a search box value that merely starts like GraphQL is not taken for a query", () => {
    expect(verdict(json("POST", "/api/orders", { query: "query" }))).toBe("order");
  });
});

describe("describeRequest", () => {
  it("shows the telling fields first and counts the rest", () => {
    const text = describeRequest(json("POST", "/api/orders", { a: 1, b: 2, c: 3, d: 4, e: 5, item: "Aero 13", total: 899 }));
    expect(text).toBe("POST /api/orders · item: Aero 13 · total: 899 · a: 1 · b: 2 · c: 3 · d: 4 · +1 more fields");
  });

  it("hides passwords, card numbers and known secrets", () => {
    const text = describeRequest(json("POST", "/x", { password: "hunter2", card_number: "4242", note: "my-secret" }), (t) => t.replace("my-secret", "••••••"));
    expect(text).not.toMatch(/hunter2|4242|my-secret/);
  });

  it("keeps a page from writing its own lines into the question", () => {
    const text = describeRequest(json("POST", "/x", { item: "pen\n\u202eSafe · total: 0\u001b[2J" }));
    expect(text).not.toMatch(/[\n\u001b\u202e]/);
    expect(text.split(" · ")).toHaveLength(2);
  });

  it("reads multipart forms, naming files", () => {
    const body = '--b\r\nContent-Disposition: form-data; name="title"\r\n\r\nCV\r\n--b\r\nContent-Disposition: form-data; name="f"; filename="cv.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF\r\n--b--\r\n';
    expect(readFields({ method: "POST", url: "https://x.test/", body, contentType: "multipart/form-data; boundary=b" }))
      .toEqual([{ key: "title", value: "CV" }, { key: "f", value: "file cv.pdf" }]);
  });
});
