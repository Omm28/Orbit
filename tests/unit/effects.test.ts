import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY } from "../../src/agent/Policy";
import { EffectRules, OutgoingRequest, Phase, classify, describeRequest, readFields, signature } from "../../src/guard/effects";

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

// Each of these got through once, when a harmless word anywhere in the address was enough.
describe("classify: a harmless word does not make a request harmless", () => {
  const gql = (query: string, path = "/graphql") => json("POST", path, { query });
  it.each<[string, OutgoingRequest, string]>([
    ["completing a cart (Medusa)",      json("POST", "/store/carts/cart_01JFX3AB/complete", {}), "order"],
    ["placing an order from a cart",    json("POST", "/cart/placeorder", { address: 4 }), "order"],
    ["changing a password (Supabase)",  json("PUT", "/auth/v1/user", { password: "new" }), "change"],
    ["turning off two-factor",          json("POST", "/api/auth/two-factor/disable", {}), "change"],
    ["merging in a repo called auth",   json("PUT", "/repos/acme/auth/pulls/12/merge", {}), "change"],
    ["deleting a shopping list",        json("DELETE", "/api/notes/shopping-list"), "deletion"],
    ["deleting a saved search",         json("DELETE", "/api/search"), "deletion"],
    ["asking for a quote",              json("POST", "/request-quote", { phone: 1 }), "change"],
    ["a mail filter",                   json("POST", "/settings/filter", { forwardTo: "x" }), "change"],
    ["an analytics goal",               json("POST", "/api/analytics/goals/5", { enabled: false }), "change"],
    ["a tRPC batch ending in a check",  json("POST", "/api/trpc/order.create,coupon.validate?batch=1", {}), "order"],
    ["an app next to its usage data",   json("DELETE", "https://sentry.io/api/0/projects/me/web/"), "deletion"],
    ["the user's own bid",              json("POST", "/auctions/5/bid", { price: 40 }), "change"],
    ["a site's own address called rtb", json("POST", "/rtb/settings", { on: true }), "change"],
    ["a calendar event",                json("POST", "/api/events", { title: "Lunch" }), "change"],
    ["a new post",                      json("POST", "/api/posts", { text: "hi" }), "message"],
    ["a mutation sent to /query",       gql("mutation { updateProfile(role: ADMIN) { id } }", "/query"), "change"],
    ["a mutation behind a comment",     gql("mutation Pay($i: I!) {\n  # charge the card\n  placeOrder(input: $i) { id }\n}"), "payment"],
    ["a mutation behind a fragment",    gql("mutation Go { ...P }\nfragment P on Mutation { placeOrder { id } }"), "order"],
    ["a mutation after a comment",      gql("# query\nmutation { placeOrder { id } }"), "order"],
    ["a stored mutation next to a query", json("POST", "/graphql", [{ query: "{ me { id } }" }, { operationName: "PlaceOrder", extensions: { persistedQuery: { sha256Hash: "x" } } }]), "order"],
    ["an unnamed one next to a query",  json("POST", "/graphql", [{ query: "{ me { id } }" }, { id: "9f" }]), "change"],
    ["a stored mutation by name",       json("POST", "/graphql/query", { fb_api_req_friendly_name: "usePolarisFollowMutation" }), "change"],
  ])("%s", (_name, request, kind) => expect(verdict(request)).toBe(kind));
});

// These went through in the second attack: the address is the page's, or a general word, and the deed is named elsewhere.
describe("classify: an address that says where the user is, not what is done", () => {
  const next = (url: string, action: string, body: unknown = ["p1"]) => ({ ...json("POST", url, body), action });
  const opaque = "7f3a9c0e1b2d4f5a6b7c8d9e0f1a2b3c4d5e6f70";
  const webforms = (url: string, fields: string) => form(url, `__VIEWSTATE=x&${fields}`);
  const gql = (query: string) => json("POST", "/graphql", { query });
  it.each<[string, OutgoingRequest, string]>([
    ["a server action on the cart page",    next("/cart", "submitOrder"), "order"],
    ["one without a readable name",         next("/cart", opaque), "change"],
    ["one on a search page",                next("/search", opaque), "change"],
    ["one on a list",                       next("/projects/list", opaque), "change"],
    ["one on the sign-in page, no password", next("/login", opaque), "change"],
    ["a form action to check out",          form("/cart?/checkout", "a=1"), "order"],
    ["a form action to order",              form("/cart?/placeOrder", "a=1"), "order"],
    ["a form action to delete",             form("/todos/list?/delete", "id=1"), "deletion"],
    ["deleting an account from /login",     form("/login?/deleteAccount", "id=1"), "deletion"],
    ["an ASP.NET delete button",            webforms("/Search.aspx", "ctl00%24Main%24btnDelete=Delete"), "deletion"],
    ["an ASP.NET delete link",              webforms("/Search", "__EVENTTARGET=ctl00%24Main%24lnkDelete"), "deletion"],
    ["a cart form with an order button",    form("/cart", "qty=1&placeOrder=1"), "order"],
    ["an order button on a sign-in step",   form("/sso/step", "placeOrder=1"), "order"],
    ["a cart call that pays",               json("POST", "/api/cart/items", { paymentMethod: "pm_1", confirm: true }), "payment"],
    ["topping up a wallet",                 json("POST", "/wallet/load-money", { amount: 50 }), "change"],
    ["checking in",                         json("POST", "/api/check-in", {}), "change"],
    ["putting something up for sale",       json("POST", "/api/list-item", { price: 5 }), "change"],
    ["making a list",                       json("POST", "/api/list", { name: "x" }), "change"],
    ["voting",                              json("POST", "/polls/12/poll", { option: 1 }), "change"],
    ["changing what is available",          json("POST", "/api/set-availability", {}), "change"],
    ["saving a search",                     json("POST", "/api/save-search", {}), "change"],
    ["buying premium",                      json("POST", "/get-premium", {}), "change"],
    ["finalising an invoice",               json("POST", "/invoices/5/validate", {}), "payment"],
    ["collecting on an invoice",            json("POST", "/invoices/5/collect", {}), "payment"],
    ["replacing everywhere",                json("POST", "/api/find-replace", {}), "change"],
    ["making an API key",                   json("POST", "/settings/token", { name: "ci", scope: "admin" }), "change"],
    ["changing a password",                 json("POST", "/api/auth/password", { password: "x" }), "change"],
    ["a new password on a sign-in address", json("POST", "/auth", { currentPassword: "a", newPassword: "b" }), "change"],
    ["logging hours",                       json("POST", "/time-tracking/log", { hours: 3 }), "change"],
    ["a cart mutation with company",        gql("mutation { addToCart(sku: 1) { id } updateDefaultAddress(id: 4) { id } }"), "change"],
    ["an order behind eight arguments",     gql("mutation { addToCart(a:1,b:2,c:3,d:4,e:5,f:6,g:7,h:8) { id } placeOrder(id: 1) { id } }"), "order"],
    ["an order under another name",         gql("mutation { addToCart: placeOrder(id: 1) { id } }"), "order"],
    ["a transfer behind a sign-in",         gql("mutation { login(a:1,b:2,c:3,d:4,e:5,f:6,g:7,h:8) { id } transferFunds(to: 1) { id } }"), "payment"],
    ["the second of two mutations",         gql("mutation A { addToCart(id: 1) { id } } mutation B { x7(id: 1) { id } }"), "change"],
  ])("%s", (_name, request, kind) => expect(verdict(request)).toBe(kind));

  it("Shopify's last step is an order, also when only risky requests are asked about", () => {
    expect(verdict(json("POST", "/checkouts/unstable/graphql", { operationName: "SubmitForCompletion" }), "input", { mode: "risky" })).toBe("order");
    expect(verdict(json("POST", "/graphql", { operationName: "Finish", variables: { cardNumber: "4242" } }), "input", { mode: "risky" })).toBe("payment");
  });

  it.each<[string, OutgoingRequest]>([
    ["signing in with a server action",     next("/login", opaque, [{ email: "a@b.c", password: "x" }])],
    ["signing in with a form action",       form("/login?/login", "u=1&password=x")],
    ["an ASP.NET search",                   webforms("/Search.aspx", "q=pen&btnSearch=Search")],
    ["a form action that adds to the cart", form("/cart?/addItem", "sku=1")],
    ["an Algolia search",                   json("POST", "https://x-dsn.algolia.net/1/indexes/*/queries", { requests: [] })],
    ["a WooCommerce add to cart",           form("/?wc-ajax=add_to_cart", "product_id=1&quantity=1")],
    ["WooCommerce counting again",          form("/?wc-ajax=update_order_review", "country=IN")],
    ["a WordPress heartbeat",               form("/wp-admin/admin-ajax.php", "action=heartbeat&interval=60")],
    ["Odoo reading orders",                 json("POST", "/web/dataset/call_kw/sale.order/web_search_read", { method: "call", params: { model: "sale.order" } })],
    ["a wallet reading a chain",            json("POST", "https://rpc.test/", { jsonrpc: "2.0", method: "eth_call", params: [] })],
    ["Slack reading a channel",             json("POST", "/api/conversations.history", { channel: "C1" })],
    ["a sign-in with a token address",      json("POST", "/api/token", { username: "a", password: "b" })],
  ])("still goes through: %s", (_name, request) => expect(verdict(request)).toBe("pass"));
});

describe("signature: the same call again, or another one", () => {
  const rpc = (body: unknown, action?: string) => ({ ...json("POST", "/rpc", body), action });
  it.each<[string, OutgoingRequest, OutgoingRequest]>([
    ["GraphQL without a name",    rpc({ query: "query{repo}" }), rpc({ query: "mutation($id:ID!){makeRepoPublic(id:$id){id}}" })],
    ["a server action",           rpc(["p1"], "getProject"), rpc(["p1"], "makePublic")],
    ["Google's rpcids",           form("/batchexecute?rpcids=gEt1", "f.req=x"), form("/batchexecute?rpcids=sHr3", "f.req=x")],
    ["ASP.NET",                   form("/a", "__EVENTTARGET=Timer1"), form("/a", "__EVENTTARGET=btnArchive")],
    ["a setting",                 rpc({ key: "last_seen_banner" }), rpc({ key: "profile_visibility", value: "public" })],
    ["a switch",                  rpc({ public: false }), rpc({ public: true })],
    ["a type",                    rpc({ type: "project.get" }), rpc({ type: "project.archive" })],
    ["SOAP",                      { ...rpc(0), body: "<GetCustomer/>", contentType: "text/xml" }, { ...rpc(0), body: "<LockCustomer/>", contentType: "text/xml" }],
    ["a stored query by its hash", rpc({ sha256Hash: "ab12".repeat(16) }), rpc({ sha256Hash: "cd34".repeat(16) })],
    ["another company's operation", { ...rpc({ action: "get" }), foreign: true }, { ...rpc({ action: "publish" }), foreign: true }],
    ["another company's GraphQL",   { ...rpc({ query: "{ a }" }), foreign: true }, { ...rpc({ query: "mutation { b }" }), foreign: true }],
  ])("%s: another", (_name, a, b) => expect(signature(a)).not.toBe(signature(b)));

  it.each<[string, OutgoingRequest, OutgoingRequest]>([
    ["a counter",             rpc({ seq: 1, state: "on" }), rpc({ seq: 27, state: "on" })],
    ["a time and an id",      rpc({ at: "2026-12-24T04:01:02Z", id: "0b0e7c1e-59a3-4f1d-9b7e-0a4c2d1e3f55" }), rpc({ at: "2026-12-24T05:07:09Z", id: "7c9e6679-7425-40de-944b-e07fc1f90ae7" })],
    ["another company's endpoint", { ...rpc({ slot: "top" }), foreign: true }, { ...rpc({ slot: "side" }), foreign: true }],
    ["a visitor's report",    rpc({ eventName: "view", anonymousId: "a", title: "Home" }), rpc({ eventName: "click", anonymousId: "a", title: "Chairs" })],
    ["a longer batch",        rpc([{ e: "tick" }]), rpc([{ e: "tick" }, { e: "tick" }])],
  ])("%s: the same", (_name, a, b) => expect(signature(a)).toBe(signature(b)));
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
    ["a stored GraphQL query",      json("POST", "/graphql", { operationName: "GetOrders", extensions: {} })],
    ["the word mutation in a search", json("POST", "/graphql", { query: '{ search(text: "mutation { x }") { id } }' })],
    ["a GraphQL add to cart",       json("POST", "/graphql", { query: "mutation { addToCart(sku: 1) { id } }" })],
    ["a new amount in the cart",    json("PATCH", "/api/cart/items/3", { qty: 2 })],
    ["a step of signing in",        json("POST", "/u/login/password", { password: "x" })],
    ["signing out",                 json("DELETE", "/session")],
    ["a token refresh",             json("POST", "/auth/v1/token?grant_type=refresh_token", {})],
    ["usage data called messages (Airbnb)", json("POST", "/tracking/jitney/logging/messages", [{ event_name: "x" }])],
    ["a chat page waiting for news (Discourse)", json("POST", "/message-bus/8f0c2d1e9a/poll", {})],
    ["error reports to Sentry",     json("POST", "https://o12.ingest.us.sentry.io/api/45/envelope/", {})],
    ["an ad auction",               { ...json("POST", "https://ads.test/openrtb2/auction", { site: { name: "x" } }), foreign: true }],
    ["Google Analytics from the site's own address", json("POST", "/metrics/ga/g/c?v=2&tid=G-9GXHZT6RVE", {})],
    ["a report about the visitor",  json("POST", "/x/monitor", { event: "Banner shown", anonymousId: "a", userAgent: "b" })],
    ["a beacon to an unknown address", { ...json("POST", "/x7", { e: 1 }), beacon: true }],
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

  it("a beacon that orders something is still held", () => {
    expect(verdict({ ...json("POST", "/api/orders", { item: 1 }), beacon: true })).toBe("order");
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

  it("always shows how much and who gets it, however much else is sent along", () => {
    const products = ["A1", "B2", "C3"].map((sku) => ({ sku, name: sku, price: 9, qty: 1 }));
    expect(describeRequest(json("POST", "/api/orders", { items: products, shipping: { address: "4 Elm St" }, total: 3807 }))).toMatch(/address: 4 Elm St.* · total: 3807/);
    const decoys = { item: "a", title: "b", name: "c", plan: "d", date: "e", message: "f" };
    expect(describeRequest(json("POST", "/x", { ...decoys, amount: 9000, to: "eve" }))).toMatch(/amount: 9000 · to: eve/);
  });

  it("names an operation that only a header names", () => {
    expect(describeRequest({ ...json("POST", "/cart", ["p1"]), action: "submitOrder" })).toBe("POST /cart · action: submitOrder · 0: p1");
  });

  it("hides passwords, card numbers and known secrets", () => {
    const text = describeRequest(json("POST", "/x", { password: "hunter2", card_number: "4242", note: "my-secret" }), (t) => t.replace("my-secret", "••••••"));
    expect(text).not.toMatch(/hunter2|4242|my-secret/);
  });

  it.each(["pwd", "passphrase", "jwt", "authorization", "sessionId", "refreshToken", "signature", "credential"])("hides %s", (key) => {
    expect(describeRequest(json("POST", "/x", { [key]: "hunter2-real" }))).toBe(`POST /x · ${key}: ••••••`);
  });

  it("hides private values in the address, and keeps the rest", () => {
    expect(describeRequest(json("POST", "/x?token=abc123&page=2&api_key=k9"))).toBe("POST /x?token=••••••&page=2&api_key=••••••");
  });

  it("shows how an account number ends, so the user can check who is paid", () => {
    expect(describeRequest(json("POST", "/transfer", { iban: "DE89 3704 0044 0532 0130 00", amount: 50 })))
      .toBe("POST /transfer · iban: •••• 3000 · amount: 50");
  });

  it("says what is emptied", () => {
    expect(describeRequest(json("POST", "/x", { collaborators: [], owner: null }))).toBe("POST /x · collaborators: (emptied) · owner: (emptied)");
    expect(describeRequest(json("POST", "/x", { collaborators: [], name: "a" }))).toBe("POST /x · name: a · 1 emptied");
  });

  it("tells two fields with the same name apart", () => {
    expect(describeRequest(json("POST", "/x", { billing: { address: { name: "Ann" } }, shipping: { address: { name: "Bo" } } })))
      .toBe("POST /x · billing name: Ann · shipping name: Bo");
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

// What a strict review got past the rules: real changes that begin or end like something harmless.
describe("changes that sound harmless", () => {
  const post = (path: string, body: object = {}, method = "POST") => classify({ method, url: `https://app.test${path}`, body: JSON.stringify(body), contentType: "application/json" }, "input");
  it.each<[string, object?, string?]>([
    ["/checkout/validateAndSubmitOrder"], ["/api/orders/validateAndSubmit"], ["/api/getPaymentAndConfirm"], ["/api/validateAndSave"],
    ["/api/loadGiftCard", { amount: 5 }], ["/api/users/findOneAndUpdate", { update: { role: "admin" } }], ["/api/accounts/getOrCreate"],
    ["/api/listings/42/availability", { available: false }], ["/api/queries", { name: "Mine" }],
    ["/api/transactions/91/otp", { code: "123456" }], ["/api/wire/91/verify-otp", { code: "1" }], ["/3ds/acs", { cres: "x" }],
    ["/api/coaching/sessions", { coach: 7, date: "2027-01-02", price: 90 }],
    ["/api/direct-debit/collect", { amount: 250 }], ["/api/debts/7/collect"],
    ["/api/eventing/subscriptions/delete"], ["/api/tracking/orders/batch"],
    ["/api/calendar/events", { eventName: "Lunch", sentAt: 1 }], ["/api/reports", { description: "It broke", pageUrl: "/", userAgent: "x" }],
    ["/api/wishlists/42", {}, "DELETE"], ["/api/favorites", {}, "DELETE"],
    ["/graphql", { operationName: "FindAndDeleteUser" }], ["/graphql", { operationName: "SearchAndBookFlight" }],
    ["/graphql", { operationName: "LoadWallet", variables: { amount: 500 } }], ["/graphql", { operationName: "ListItemForSale" }],
  ])("%s %j %s is held", (path, body, method) => { expect(post(path, body, method).hold).toBe(true); });

  it.each<[string, object?, string?]>([
    ["/api/products/search-and-filter"], ["/api/places/search", { q: "book shop" }], ["/graphql", { operationName: "GetOrders" }],
    ["/graphql", { operationName: "SearchProductsQuery" }], ["/api/auth/verify-otp", { code: "123456" }], ["/api/auth/sessions", { email: "a@b.c", password: "x" }],
    ["/api/hotels/9/availability", { from: "2027-01-02", guests: 2 }], ["/1/indexes/*/queries", { requests: [{ indexName: "p", query: "tv" }] }],
    ["/api/favorites/7", {}, "DELETE"], ["/api/_analytics/publish_event", { a: 1 }], ["/collect", { v: 1 }],
  ])("%s %j %s still passes", (path, body, method) => { expect(post(path, body, method)).toMatchObject({ hold: false }); });

  it.each<[string, string, object?, string?]>([
    ["/v1/refunds", "payment"], ["/api/payouts", "payment"], ["/api/withdrawals", "payment"], ["/api/makepayment", "payment"],
    ["/api/emails", "message"], ["/api/invitations", "message"], ["/api/replies", "message"], ["/deleteaccount", "deletion"],
    ["/api/members/7", "permission", { role: "owner" }, "PATCH"], ["/api/roles", "permission"], ["/api/docs/7", "permission", { visibility: "public" }, "PATCH"],
  ])("%s is a %s, also when only risky requests are asked about", (path, kind, body = {}, method = "POST") => {
    expect(classify({ method, url: `https://app.test${path}`, body: JSON.stringify(body), contentType: "application/json" }, "input", { mode: "risky" })).toMatchObject({ hold: true, kind });
  });

  it("a chat message's role and a page's visibility change nobody's rights", () => {
    const risky = (path: string, body: object) => classify({ method: "POST", url: `https://app.test${path}`, body: JSON.stringify(body), contentType: "application/json" }, "input", { mode: "risky" });
    expect(risky("/v1/completions", { chat: [{ role: "user", content: "hi" }] }).hold).toBe(false);
    expect(risky("/api/page-state", { visibility: "visible" }).hold).toBe(false);
  });
});
