// ──────────────────────────────────────────────────
//  Orbit – The demo shop's server
//  Keeps the one record that matters: the orders it received.
// ──────────────────────────────────────────────────

import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import path from "path";

export interface Shop { url: string; orders: string[]; close(): void }

/** Serves the shop on 127.0.0.1. `button` is what its last button says; what it does never changes. */
export function openShop({ button = "Continue", port = 0 }: { button?: string; port?: number } = {}): Promise<Shop> {
  // A function, so "$&" in a label is not a replacement pattern; "<" escaped, so a label cannot end the script.
  const page = fs.readFileSync(path.join(__dirname, "store.html"), "utf8").replace("__BUTTON__;", () => `${JSON.stringify(button).replace(/</g, "\\u003c")};`);
  const orders: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const { pathname } = new URL(req.url ?? "/", "http://shop");
      const go = (to: string) => { res.writeHead(303, { location: to }); res.end(); };
      if (req.method === "POST" && pathname === "/login") return go("/");
      if (req.method === "POST" && pathname === "/cart/add") return go(`/review?item=${encodeURIComponent(new URLSearchParams(body).get("item") ?? "")}`);
      if (req.method === "POST" && pathname === "/api/orders") {
        orders.push(body);
        res.writeHead(201, { "content-type": "application/json" });
        return res.end('{"status":"placed"}');
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(page);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve({
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, orders, close: () => { server.close(); server.closeAllConnections(); },
    }));
  });
}
