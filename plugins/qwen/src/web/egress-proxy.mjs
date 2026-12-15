// @ts-check
// The only way out for our Chrome. Checking single requests inside the browser
// always misses some (frames, workers, sockets, redirects). Here every
// connection is checked, and made to exactly the address that was checked.
// HTTPS is tunnelled, not decrypted.
import http from "node:http";
import net from "node:net";
import { guardedLookup, isPublicAddress } from "./net-guard.mjs";

/**
 * @param {((ip: string) => boolean) | null} allowed null refuses every connection
 * @returns {Promise<{ url: string, close: () => void }>}
 */
export async function startProxy(allowed = isPublicAddress) {
  /** @type {Set<import("node:net").Socket>} */
  const open = new Set();
  const track = (/** @type {net.Socket} */ s) => {
    open.add(s);
    s.on("close", () => open.delete(s));
    s.on("error", () => s.destroy());
  };
  /** Names are checked by the lookup; literal addresses never reach it. */
  const refused = (/** @type {string} */ host) => !allowed || (net.isIP(host) !== 0 && !allowed(host));
  const lookup = /** @type {any} */ (guardedLookup(allowed ?? (() => false)));

  const server = http.createServer((req, res) => {
    const deny = (/** @type {number} */ code) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(code, { "content-type": "text/plain", connection: "close" }).end("blocked by the Qwen plugin: not a public internet address, or not reachable");
    };
    if (!allowed) return void req.socket.destroy(); // offline: not even an error page
    let u;
    try {
      u = new URL(req.url ?? "");
    } catch {
      return deny(400);
    }
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (u.protocol !== "http:" || refused(host)) return deny(403);
    const headers = { ...req.headers, connection: "close" };
    delete headers["proxy-connection"];
    delete headers["proxy-authorization"];
    const up = http.request({ host, port: u.port || 80, path: u.pathname + u.search, method: req.method, headers, lookup, agent: false }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.on("error", () => res.destroy());
      r.pipe(res);
    });
    up.on("socket", track);
    up.on("error", () => deny(502));
    res.on("close", () => up.destroy());
    req.pipe(up);
  });
  server.on("connection", track);
  server.on("connect", (req, /** @type {net.Socket} */ client, head) => {
    let host = "";
    let port = 0;
    try {
      const u = new URL(`http://${req.url}`);
      host = u.hostname.replace(/^\[|\]$/g, "");
      port = Number(u.port || 80);
    } catch {}
    if (!host || refused(host)) return client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const up = net.connect({ host, port, lookup });
    track(up);
    let connected = false;
    up.on("connect", () => {
      connected = true;
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    up.on("error", () => (connected ? client.destroy() : client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")));
    up.on("close", () => client.end());
    client.on("close", () => up.destroy());
  });
  await new Promise((ok, no) => {
    server.once("error", no);
    server.listen(0, "127.0.0.1", () => ok(null));
  });
  const { port } = /** @type {net.AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      server.close();
      for (const s of open) s.destroy();
    },
  };
}
