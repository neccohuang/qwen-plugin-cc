// @ts-check
// Drives a separate Chrome over --remote-debugging-pipe. No port is opened, and
// Chrome exits by itself when this process dies because the pipe closes.
import { spawn } from "node:child_process";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { startProxy } from "./egress-proxy.mjs";
import { checkWebUrl, isPublicAddress } from "./net-guard.mjs";

const MAC = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"];
const LINUX = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];
const LOAD_TIMEOUT_MS = 30000;

/** @returns {string | null} */
export function findChrome() {
  if (process.platform === "darwin") return MAC.find((p) => fs.existsSync(p)) ?? null;
  for (const name of LINUX) {
    for (const d of (process.env.PATH ?? "").split(path.delimiter)) if (d && fs.existsSync(path.join(d, name))) return path.join(d, name);
  }
  return null;
}

const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));

/** Reject host names that do not resolve to the public internet. */
export async function assertPublicHost(/** @type {string} */ url, allowed = isPublicAddress) {
  const host = checkWebUrl(url, allowed).hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) return;
  const list = await dns.lookup(host, { all: true });
  const bad = list.find((a) => !allowed(a.address));
  if (bad || !list.length) throw new Error(`blocked: ${host} resolves to ${bad?.address ?? "nothing"}, which is not a public internet address`);
}

export class Chrome {
  /**
   * @param {{ profileDir: string, headless: boolean, startUrl?: string, throwaway?: boolean, offline?: boolean, allowed?: (ip: string) => boolean }} o
   */
  static async launch({ profileDir, headless, startUrl = "about:blank", throwaway = false, offline = false, allowed = isPublicAddress }) {
    const bin = findChrome();
    if (!bin) throw new Error("Google Chrome was not found on this computer");
    const proxy = await startProxy(offline ? null : allowed);
    const child = spawn(bin, [
      ...(headless ? ["--headless=new"] : ["--new-window"]),
      "--remote-debugging-pipe", `--user-data-dir=${profileDir}`,
      "--no-first-run", "--no-default-browser-check", "--disable-sync", "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-breakpad", "--metrics-recording-only",
      "--disable-features=PasswordManagerOnboarding,AutofillServerCommunication",
      // Our tabs are never in front; without these their timers run once a second or less.
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
      // Everything goes through our proxy, this computer's own addresses included.
      `--proxy-server=${proxy.url}`, "--proxy-bypass-list=<-loopback>", "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--webrtc-ip-handling-policy=disable_non_proxied_udp",
      ...(throwaway ? ["--use-mock-keychain", "--password-store=basic"] : []),
      startUrl,
    ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    const c = new Chrome(child, allowed);
    c.exited.then(proxy.close);
    await c.send("Browser.getVersion");
    return c;
  }

  /** @param {import("node:child_process").ChildProcess} child @param {(ip: string) => boolean} allowed */
  constructor(child, allowed) {
    this.child = child;
    this.allowed = allowed;
    this.id = 0;
    /** @type {Map<number, {ok: (v: any) => void, no: (e: Error) => void}>} */
    this.pending = new Map();
    /** @type {Set<(m: any) => void>} */
    this.listeners = new Set();
    this.exited = new Promise((r) => {
      const done = () => {
        for (const p of this.pending.values()) p.no(new Error("the browser was closed"));
        this.pending.clear();
        this.closed = true;
        r(null);
      };
      child.once("close", done);
      child.once("error", done);
    });
    this.closed = false;
    this.out = /** @type {import("node:stream").Writable} */ (child.stdio[3]);
    this.out.on("error", () => {});
    /** @type {Buffer[]} */
    let parts = [];
    /** @type {any} */ (child.stdio[4]).on("data", (/** @type {Buffer} */ d) => {
      let i;
      while ((i = d.indexOf(0)) >= 0) {
        parts.push(d.subarray(0, i));
        d = d.subarray(i + 1);
        const m = JSON.parse(Buffer.concat(parts).toString("utf8"));
        parts = [];
        const p = this.pending.get(m.id);
        if (p) {
          this.pending.delete(m.id);
          if (m.error) p.no(new Error(m.error.message));
          else p.ok(m.result);
        } else for (const l of this.listeners) l(m);
      }
      parts.push(d);
    });
  }

  /** @param {string} method @param {any} [params] @param {string} [sessionId] @returns {Promise<any>} */
  send(method, params = {}, sessionId, timeoutMs = LOAD_TIMEOUT_MS) {
    if (this.closed) return Promise.reject(new Error("the browser was closed"));
    return new Promise((ok, no) => {
      const id = ++this.id;
      const t = setTimeout(() => {
        this.pending.delete(id);
        no(new Error("the browser did not answer in time"));
      }, timeoutMs);
      this.pending.set(id, { ok: (v) => (clearTimeout(t), ok(v)), no: (e) => (clearTimeout(t), no(e)) });
      this.out.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
  }

  /**
   * Run fn in a background tab. Every page load in it, redirects included, must
   * pass mayLoad. (The proxy keeps all other traffic on the public internet.)
   * @template T
   * @param {(u: string) => string | null} mayLoad returns a reason to refuse
   * @param {(tab: { session: string, open: (url: string) => Promise<void> }) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async withTab(mayLoad, fn) {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank", background: true });
    let refused = "";
    /** @type {() => void} */
    let loaded = () => {};
    let mainFrame = "";
    /** @type {string} */
    let session = "";
    const listener = async (/** @type {any} */ m) => {
      if (m.sessionId !== session) return;
      if (m.method === "Page.loadEventFired") loaded();
      if (m.method === "Page.javascriptDialogOpening") this.send("Page.handleJavaScriptDialog", { accept: false }, session).catch(() => {});
      if (m.method === "Fetch.requestPaused") {
        const url = m.params.request.url;
        let why = null;
        if (m.params.frameId === mainFrame) {
          why = mayLoad(url);
          if (!why) why = await assertPublicHost(url, this.allowed).then(() => null, (e) => e.message);
          if (why) refused = why;
        }
        const id = { requestId: m.params.requestId };
        this.send(why ? "Fetch.failRequest" : "Fetch.continueRequest", why ? { ...id, errorReason: "BlockedByClient" } : id, session).catch(() => {});
      }
    };
    try {
      ({ sessionId: session } = await this.send("Target.attachToTarget", { targetId, flatten: true }));
      this.listeners.add(listener);
      await this.send("Page.enable", {}, session);
      await this.send("Network.enable", {}, session);
      mainFrame = (await this.send("Page.getFrameTree", {}, session)).frameTree.frame.id;
      await this.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document" }] }, session);
      await this.send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
      const open = async (/** @type {string} */ url) => {
        const done = new Promise((r) => (loaded = () => r(null)));
        const nav = await this.send("Page.navigate", { url }, session);
        if (refused) throw new Error(refused);
        if (nav.errorText) throw new Error(`could not open the page: ${nav.errorText}`);
        await Promise.race([done, sleep(LOAD_TIMEOUT_MS)]);
        if (refused) throw new Error(refused);
      };
      return await fn({ session, open });
    } finally {
      this.listeners.delete(listener);
      await this.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }

  /**
   * The page as the browser shows it, after scripts ran and lazy images loaded.
   * @param {string} url @param {(u: string) => string | null} mayLoad
   * @returns {Promise<{ url: string, status: number, html: string, images: {url: string, alt: string, size: string}[] }>}
   */
  readPage(url, mayLoad = () => null) {
    return this.withTab(mayLoad, async ({ session, open }) => {
      let status = 0;
      const onStatus = (/** @type {any} */ m) => {
        if (m.sessionId === session && m.method === "Network.responseReceived" && m.params.type === "Document" && !status) status = m.params.response.status;
      };
      this.listeners.add(onStatus);
      try {
        await open(url);
      } finally {
        this.listeners.delete(onStatus);
      }
      const { frameTree } = await this.send("Page.getFrameTree", {}, session);
      // A world of its own: the page's scripts cannot tamper with the reader.
      const { executionContextId } = await this.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id }, session);
      const r = await this.send("Runtime.evaluate", { contextId: executionContextId, expression: `(${readInPage})()`, awaitPromise: true, returnByValue: true }, session, 60000);
      if (r.exceptionDetails) throw new Error("the page changed while it was being read; try again");
      const why = mayLoad(r.result.value.url);
      if (why) throw new Error(why);
      return { ...r.result.value, status };
    });
  }

  /**
   * One request with the browser's login state, like opening the address, but
   * the answer goes to us. A redirect is returned, not followed, so the caller
   * decides about the next address. Cookies stay inside Chrome.
   * @param {string} url @param {{ maxBytes: number, referrer?: string, timeoutMs?: number }} o
   * @returns {Promise<{ location: string } | { location?: undefined, contentType: string, disposition: string, body: Buffer }>}
   */
  async fetchHop(url, { maxBytes, referrer, timeoutMs = 300000 }) {
    const deadline = Date.now() + timeoutMs;
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank", background: true });
    /** @type {(m: any) => void} */
    let listener = () => {};
    try {
      const { sessionId: session } = await this.send("Target.attachToTarget", { targetId, flatten: true });
      await this.send("Network.enable", {}, session);
      await this.send("Network.setBypassServiceWorker", { bypass: true }, session);
      let sent = false;
      const answer = new Promise((ok) => {
        listener = (m) => {
          if (m.sessionId !== session || m.method !== "Fetch.requestPaused") return;
          const p = m.params;
          if (p.responseStatusCode !== undefined || p.responseErrorReason) return ok(p);
          if (sent) return void this.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }, session).catch(() => {});
          sent = true;
          // Some servers answer "text/html" requests for a picture with a page around it.
          const headers = Object.entries({ ...p.request.headers, Accept: "*/*" }).map(([name, value]) => ({ name, value }));
          this.send("Fetch.continueRequest", { requestId: p.requestId, headers }, session).catch(() => {});
        };
        this.listeners.add(listener);
      });
      await this.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }, { urlPattern: "*", requestStage: "Response" }] }, session);
      this.send("Page.navigate", { url, ...(referrer ? { referrer, referrerPolicy: "unsafeUrl" } : {}) }, session, timeoutMs).catch(() => {});
      const gone = this.exited.then(() => Promise.reject(new Error("the browser was closed")));
      gone.catch(() => {});
      const p = await Promise.race([answer, gone, sleep(Math.min(60000, timeoutMs)).then(() => Promise.reject(new Error("timed out")))]);
      if (p.responseErrorReason) throw new Error(`could not connect (${p.responseErrorReason})`);
      const h = Object.fromEntries((p.responseHeaders ?? []).map((/** @type {any} */ x) => [x.name.toLowerCase(), String(x.value)]));
      if (p.responseStatusCode >= 300 && p.responseStatusCode < 400 && h.location) return { location: h.location };
      if (p.responseStatusCode !== 200) throw new Error(`HTTP ${p.responseStatusCode}`);
      const { stream } = await this.send("Fetch.takeResponseBodyAsStream", { requestId: p.requestId }, session);
      const chunks = [];
      let size = 0;
      for (;;) {
        const x = await this.send("IO.read", { handle: stream, size: 1 << 20 }, session);
        const b = Buffer.from(x.data, x.base64Encoded ? "base64" : "utf8");
        size += b.length;
        if (size > maxBytes) throw new Error(`larger than the limit of ${Math.round(maxBytes / 1e6)} MB`);
        if (Date.now() > deadline) throw new Error("timed out");
        chunks.push(b);
        if (x.eof) break;
      }
      return { contentType: h["content-type"] ?? "", disposition: h["content-disposition"] ?? "", body: Buffer.concat(chunks) };
    } finally {
      this.listeners.delete(listener);
      await this.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }

  /** Whether this browser holds cookies for a host (other than bot checks and statistics). */
  async hasLogin(/** @type {string} */ host) {
    const { cookies } = await this.send("Storage.getCookies");
    return cookies.some((/** @type {any} */ c) => {
      const d = c.domain.replace(/^\./, "").toLowerCase();
      return (host === d || (c.domain.startsWith(".") && host.endsWith(`.${d}`))) && !/^(__cf|cf_|_ga|_gid)/i.test(c.name);
    });
  }

  /**
   * Run a script written by the model on data, inside Chrome's renderer sandbox:
   * an empty page without files or access to this process. Use it only on a
   * browser launched with offline: true; there even workers have no network.
   * @param {string} code function body; gets \`data\` (parsed JSON or null) and \`text\`
   * @param {string} text @returns {Promise<string>} the result as JSON
   */
  runScript(code, text) {
    return this.withTab(() => "scripts have no network", async ({ session }) => {
      await this.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }, session);
      await this.send("Network.setBlockedURLs", { urls: ["*"] }, session);
      const expression = `(async (text) => { let data = null; try { data = JSON.parse(text); } catch {} const r = await (async (data, text, cocosUuid) => {\n${code}\n})(data, text, ${cocosUuid}); return JSON.stringify(r === undefined ? null : r); })(${JSON.stringify(text)})`;
      const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, timeout: 10000 }, session, 15000).catch((e) => {
        throw /internal error|in time|terminated/i.test(e.message) ? new Error("the script took longer than 10 seconds and was stopped") : e;
      });
      if (r.exceptionDetails) throw new Error(`script error: ${String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).split("\n").slice(0, 3).join(" ").slice(0, 500)}`);
      return String(r.result.value);
    });
  }

  async close() {
    if (!this.closed) {
      await Promise.race([this.send("Browser.close").catch(() => {}), sleep(1000)]);
      await Promise.race([this.exited, sleep(3000)]);
    }
    if (!this.closed) this.child.kill("SIGKILL");
    await this.exited;
  }
}

/**
 * Full form of a shortened Cocos Creator asset id (22 or 23 characters, perhaps
 * followed by @name). Also given to scripts, so it must not use anything outside.
 */
export function cocosUuid(/** @type {string} */ id) {
  const [short, ...rest] = String(id).split("@");
  const keep = short.length === 22 ? 2 : short.length === 23 ? 5 : 0;
  if (!keep) return id;
  const digits = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let hex = short.slice(0, keep);
  for (let i = keep; i < short.length; i += 2) hex += ((digits.indexOf(short[i]) << 6) | digits.indexOf(short[i + 1])).toString(16).padStart(3, "0");
  return [hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5"), ...rest].join("@");
}

/** Runs inside the page. */
async function readInPage() {
  /* global document, window, location, getComputedStyle, innerHeight */
  const wait = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
  const size = () => document.documentElement.outerHTML.length;
  // Wait until the content stops changing.
  for (let i = 0, same = 0, last = -1; i < 20 && same < 3; i++) {
    const n = size();
    same = n === last ? same + 1 : 0;
    last = n;
    await wait(250);
  }
  for (let i = 0; i < 25 && window.scrollY + innerHeight < document.documentElement.scrollHeight - 2; i++) {
    window.scrollBy(0, innerHeight);
    await wait(200);
  }
  await wait(300);
  const images = [];
  const name = (/** @type {Element} */ e) => e.tagName.toLowerCase() + (e.id ? `#${e.id}` : typeof e.className === "string" && e.className.trim() ? `.${e.className.trim().split(/\s+/)[0]}` : "");
  for (const i of document.images) {
    const u = i.currentSrc || i.src;
    if (/^https?:/.test(u)) images.push({ url: u, alt: i.alt || i.title || "", size: i.naturalWidth ? `${i.naturalWidth}x${i.naturalHeight}` : "" });
  }
  for (const e of [...document.querySelectorAll("*")].slice(0, 20000)) {
    for (const pseudo of [null, "::before", "::after"]) {
      const bg = getComputedStyle(e, pseudo).backgroundImage;
      if (!bg || bg === "none") continue;
      for (const m of bg.matchAll(/url\("((?:[^"\\]|\\.)*)"\)/g)) if (/^https?:/.test(m[1])) images.push({ url: m[1], alt: `CSS background of ${name(e)}`, size: "" });
    }
  }
  return { url: location.href, html: document.documentElement.outerHTML.slice(0, 10e6), images };
}

/** Remove a profile folder; Chrome may still be writing its last files. */
export function removeProfile(/** @type {string} */ dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

