// @ts-check
// HTTP GET for research jobs: public addresses only, size/time limits, manual
// redirects, no cookies, no credentials.
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import { pipeline } from "node:stream";
import { checkWebUrl, guardedLookup, isPublicAddress } from "./net-guard.mjs";

const MAX_REDIRECTS = 5;
const USER_AGENT = "Mozilla/5.0 (compatible; qwen-plugin-cc)";

/**
 * @param {string} rawUrl
 * @param {{ maxBytes: number, timeoutMs?: number, referer?: string, accept?: string, allowed?: (ip: string) => boolean }} opts
 * @returns {Promise<{ url: string, contentType: string, disposition: string, body: Buffer }>}
 */
export async function httpGet(rawUrl, { maxBytes, timeoutMs = 60000, referer, accept = "*/*", allowed = isPublicAddress }) {
  const deadline = Date.now() + timeoutMs;
  let url = checkWebUrl(rawUrl, allowed);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const r = await once(url, { maxBytes, timeoutMs: Math.max(1, deadline - Date.now()), referer, accept, allowed });
    if (!r.location) return { url: url.href, contentType: r.contentType, disposition: r.disposition, body: r.body };
    const next = checkWebUrl(new URL(r.location, url).href, allowed);
    if (url.protocol === "https:" && next.protocol === "http:") throw new Error("blocked: redirect from https to http");
    url = next;
  }
  throw new Error("too many redirects");
}

/**
 * One request without following a redirect.
 * @param {string} rawUrl
 * @param {{ maxBytes: number, timeoutMs?: number, referer?: string, allowed?: (ip: string) => boolean }} o
 * @returns {Promise<{ location: string } | { location?: undefined, contentType: string, disposition: string, body: Buffer }>}
 */
export function httpHop(rawUrl, { maxBytes, timeoutMs = 60000, referer, allowed = isPublicAddress }) {
  return once(checkWebUrl(rawUrl, allowed), { maxBytes, timeoutMs, referer, accept: "*/*", allowed });
}

/** @param {URL} url @param {any} o @returns {Promise<any>} */
function once(url, { maxBytes, timeoutMs, referer, accept, allowed }) {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? https : http;
    const headers = { "user-agent": USER_AGENT, accept, "accept-encoding": "gzip, deflate, br", ...(referer ? { referer } : {}) };
    /** @type {any} */
    const opts = { method: "GET", headers, lookup: guardedLookup(allowed), agent: false, ...(mod === https ? { rejectUnauthorized: true } : {}) };
    const timer = setTimeout(() => req.destroy(new Error("timed out")), timeoutMs);
    const fail = (/** @type {Error} */ e) => {
      clearTimeout(timer);
      req.destroy();
      reject(e);
    };
    const req = mod.request(url, opts, (res) => {
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (status >= 300 && status < 400 && location) {
        clearTimeout(timer);
        res.destroy();
        return resolve({ location });
      }
      if (status !== 200) return fail(new Error(`HTTP ${status}`));
      if (Number(res.headers["content-length"]) > maxBytes) return fail(new Error(`larger than the limit of ${Math.round(maxBytes / 1e6)} MB`));
      const enc = String(res.headers["content-encoding"] ?? "").toLowerCase();
      const decoder = enc === "gzip" || enc === "x-gzip" ? zlib.createGunzip() : enc === "br" ? zlib.createBrotliDecompress() : enc === "deflate" ? zlib.createInflate() : null;
      /** @type {NodeJS.ReadableStream} */
      const stream = decoder ? pipeline(res, decoder, (e) => e && fail(e)) : res;
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      stream.on("data", (/** @type {Buffer} */ c) => {
        size += c.length; // counted after decompression, so a zip bomb is cut off too
        if (size > maxBytes) return fail(new Error(`larger than the limit of ${Math.round(maxBytes / 1e6)} MB`));
        chunks.push(c);
      });
      stream.on("error", fail);
      res.on("aborted", () => fail(new Error("connection closed before the file was complete")));
      stream.on("end", () => {
        clearTimeout(timer);
        resolve({ contentType: String(res.headers["content-type"] ?? ""), disposition: String(res.headers["content-disposition"] ?? ""), body: Buffer.concat(chunks) });
      });
    });
    req.on("error", fail);
    req.end();
  });
}
