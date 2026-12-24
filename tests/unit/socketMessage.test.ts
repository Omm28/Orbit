import { describe, expect, it } from "vitest";
import { socketEffect } from "../../src/guard/socketMessage";

const URL_ = "wss://shop.test/live";
const kind = (message: unknown, rules = {}) => socketEffect(typeof message === "string" ? message : JSON.stringify(message), URL_, rules)?.kind;

describe("a WebSocket message that is held", () => {
  it.each<[string, unknown, string]>([
    ["plain JSON", { type: "placeOrder", item: "Aero 13" }, "order"],
    ["an action in capitals", { action: "PLACE_ORDER", data: { sku: 1 } }, "order"],
    ["Socket.IO", `42["placeOrder",{"item":"Aero 13"}]`, "order"],
    ["Socket.IO with a namespace and an answer expected", `42/shop,17["order:create",{"item":1}]`, "order"],
    ["SignalR", `{"type":1,"target":"DeleteProject","arguments":[7]}\u001e`, "deletion"],
    ["SignalR, second of two in one", `{"type":6}\u001e{"type":1,"target":"SubmitPayment","arguments":[]}\u001e`, "payment"],
    ["Phoenix channel", ["4", "9", "cart:1", "place_order", { id: 1 }], "order"],
    ["Phoenix LiveView click", ["4", "9", "lv:phx-F1", "event", { type: "click", event: "delete_account", value: {} }], "deletion"],
    ["Rails Action Cable", { command: "message", identifier: `{"channel":"Shop"}`, data: `{"action":"place_order","id":7}` }, "order"],
    ["Meteor", { msg: "method", method: "orders.insert", params: [{}], id: "3" }, "order"],
    ["GraphQL over WebSocket", { id: "1", type: "subscribe", payload: { query: "mutation { placeOrder(id: 1) { id } }" } }, "order"],
    ["Firebase, writing an order", { t: "d", d: { r: 3, a: "p", b: { p: "/orders/7", d: { item: 1 } } } }, "order"],
    ["Firebase, deleting", { t: "d", d: { r: 3, a: "p", b: { p: "/rooms/7", d: null } } }, "deletion"],
    ["STOMP", `SEND\ndestination:/app/orders\ncontent-type:application/json\n\n{"item":1}\0`, "order"],
    ["STOMP inside SockJS, as Spring sends it", JSON.stringify([`SEND\ndestination:/app/orders\n\n{"item":1}\0`]), "order"],
    ["tRPC", { id: 1, method: "mutation", params: { path: "order.create", input: {} } }, "order"],
    ["cancelling one thing", { op: "cancel", orderId: "7" }, "deletion"],
    ["a message to somebody", { type: "message", to: "bob", text: "hi" }, "message"],
    ["looking and paying", { type: "view_and_pay" }, "payment"],
    ["Feathers", `420["create","orders",{"item":1}]`, "order"],
    ["Sails", `421["post",{"url":"/orders","data":{}}]`, "order"],
    ["Socket.IO with a file attached", `451-["placeOrder",{"_placeholder":true,"num":0}]`, "order"],
    ["Ably", { action: 15, channel: "shop", messages: [{ name: "placeOrder", data: "{}" }] }, "order"],
    ["the operation as the key", { placeOrder: { item: 1 } }, "order"],
    ["a stored GraphQL mutation", { id: "1", type: "subscribe", payload: { operationName: "PlaceOrder", extensions: {} } }, "order"],
    ["Firebase, several paths at once", { t: "d", d: { r: 3, a: "m", b: { p: "/", d: { "orders/7": { a: 1 }, "users/3/n": 2 } } } }, "order"],
    ["Firebase, deleting one of several", { t: "d", d: { r: 3, a: "m", b: { p: "/", d: { "rooms/7": null } } } }, "deletion"],
    ["a batch that begins harmlessly", [{ type: "subscribe", channel: "a" }, { type: "placeOrder" }], "order"],
    ["cancelling a subscription", { type: "cancelSubscription" }, "deletion"],
    ["buying one", { type: "purchase_subscription" }, "order"],
    ["deleting a list", { type: "delete_list", id: 3 }, "deletion"],
    ["deleting a status page", { type: "delete_status_page" }, "deletion"],
    ["Convex", { type: "Mutation", requestId: 1, udfPath: "orders:place", args: [{}] }, "order"],
    ["one with its length in front", `~m~40~m~{"m":"place_order","p":[1]}`, "order"],
    ["a chat message being sent", { type: "send_message", text: "hi" }, "message"],
    ["a card number under any name", { type: "go", details: { cardNumber: "4242" } }, "payment"],
  ])("%s", (_, message, expected) => { expect(kind(message)).toBe(expected); });
});

describe("a WebSocket message that passes", () => {
  it.each<[string, unknown]>([
    ["Socket.IO ping", "2"], ["Socket.IO connect", "40"], ["an empty one", ""], ["text", "hello"],
    ["presence", { type: "presence", state: "online" }],
    ["subscribing to an order book", { method: "SUBSCRIBE", params: ["btcusdt@depth"], id: 1 }],
    ["the same, by name", { op: "orderbook.subscribe", args: ["BTC"] }],
    ["the envelope of a protocol", { type: "message", channel: "news" }],
    ["cancelling nothing in particular", { op: "cancel" }],
    ["a tRPC query", { id: 1, method: "query", params: { path: "order.list" } }],
    ...["remove_text", "remove_shape", "remove_filter", "remove_listener", "cancelUpload", "authorize", "order_book_snapshot", "set_order", "book_move",
      "messages_read", "message_seen", "message_draft", "share_cursor", "send_cursor", "cancel_typing", "Checkout Started", "order_placed"].map((type): [string, unknown] => [type, { type, id: 1 }]),
    ["a stored GraphQL subscription", { id: "1", type: "subscribe", payload: { operationName: "OnOrderUpdate" } }],
    ["nothing at all", null],
    ["Action Cable subscribing", { command: "subscribe", identifier: `{"channel":"OrdersChannel"}` }],
    ["Meteor subscribing", { msg: "sub", id: "1", name: "orders" , params: [] }],
    ["Phoenix joining a room", ["1", "1", "orders:7", "phx_join", {}]],
    ["GraphQL subscription", { id: "1", type: "subscribe", payload: { query: "subscription { orderUpdated { id } }" } }],
    ["Firebase listening", { t: "d", d: { r: 1, a: "q", b: { p: "/orders", h: "" } } }],
    ["a product whose name has an order in it", { type: "select", product: { name: "Order pad", type: "purchase book" } }],
    ["reading orders", { type: "getOrders", page: 1 }],
  ])("%s", (_, message) => { expect(kind(message)).toBeUndefined(); });
});

it("the policy's words, its exceptions and its switch count here too", () => {
  expect(kind({ type: "launch_rocket" })).toBeUndefined();
  expect(kind({ type: "launch_rocket" }, { riskyKeywords: ["launch rocket"] })).toBe("change");
  expect(kind({ type: "placeOrder" }, { allowRequests: ["^WEBSOCKET wss://shop\\.test/"] })).toBeUndefined();
  expect(kind({ type: "placeOrder" }, { mode: "off" })).toBeUndefined();
});
