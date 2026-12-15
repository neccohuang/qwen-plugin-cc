// @ts-check
// The login window: a detached process that owns one Chrome window in which the
// user logged in to ONE site. Research and download jobs ask it, over a private
// socket, to read a page or fetch a file. It decides what is allowed; cookies
// and passwords never leave Chrome.
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { processIdentity, isSameProcess } from "../jobs/process.mjs";
import { ensurePrivateDir, qwenHome, readJson, writeJsonAtomic } from "../utils/fs.mjs";
import { Chrome, findChrome, removeProfile } from "./chrome.mjs";
import { httpHop } from "./fetch.mjs";
import { readHtml } from "./html.mjs";
import { askLoginUse, closeDialogs } from "./login-consent.mjs";
import { checkWebUrl, isPublicAddress } from "./net-guard.mjs";

const MAX_AGE_MS = 12 * 3600 * 1000;
const SERVER = fileURLToPath(new URL("../../scripts/login-browser.mjs", import.meta.url));
const MARKER = "login-browser.mjs";
// Reading must not change anything on the account.
const ACTION_LINK = /(log|sign)(out|off)|(?<![a-z])(log|sign)[\s\p{P}]+(out|off)(?![a-z])|delete|remove|unsubscribe|deactivate|cancel|登出|退出登|刪除|删除|取消|ログアウト|로그아웃|abmelden|d[ée]connexion|cerrar sesi/iu;
const MAX_REDIRECTS = 8;
/** A window nobody confirmed is closed after this time. */
const UNCONFIRMED_MS = 10 * 60 * 1000;

const root = () => path.join(qwenHome(), "web");
/** Short name: Unix socket paths may have at most 103 bytes. */
const dirFor = (/** @type {string} */ session, /** @type {string} */ host) => path.join(root(), createHash("sha256").update(`${session}\n${host}`).digest("hex").slice(0, 12));

/** example.com for www.example.com; subdomains of it belong to the site. */
export const siteOf = (/** @type {string} */ url) => checkWebUrl(url, () => true).hostname.toLowerCase().replace(/^www\./, "");
export const onSite = (/** @type {string} */ url, /** @type {string} */ site) => {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return /^https?:/.test(url) && (h === site || h.endsWith(`.${site}`));
  } catch {
    return false;
  }
};

// ---- rules -----------------------------------------------------------------

/**
 * What a job may open with the user's login: the given address, and links found
 * on pages of the same site. The model cannot make up addresses, so it can
 * neither trigger actions nor smuggle data out in a URL. Files may be on other
 * sites, but the login is not used there without a yes (see getFile).
 */
export class SiteRules {
  /** @param {string} startUrl */
  constructor(startUrl) {
    this.site = siteOf(startUrl);
    /** @type {Map<string, string>} url -> page it was found on */
    this.links = new Map([[norm(startUrl), startUrl]]);
    /** @type {Map<string, string>} */
    this.files = new Map();
    /** @type {Set<string>} */
    this.actions = new Set();
  }
  /** Loads inside a tab, including redirects. @returns {string | null} */
  load = (/** @type {string} */ url) => (onSite(url, this.site) ? null : `the page leads away from ${this.site} (to ${safeHost(url)}); the login may have expired`);
  /** @returns {string | null} reason to refuse */
  page(/** @type {string} */ url) {
    if (!onSite(url, this.site)) return `only pages of ${this.site} can be opened with this login`;
    if (this.actions.has(norm(url)) || ACTION_LINK.test(safePath(url))) return "this link looks like an action (log out, delete, ...) and is not opened";
    if (!this.links.has(norm(url))) return "with a login, only the address given by the user and links found on pages already read can be opened";
    return null;
  }
  /** @returns {string | null} reason to refuse */
  file(/** @type {string} */ url) {
    if (ACTION_LINK.test(safePath(url)) && !this.files.has(norm(url))) return "this link looks like an action and is not opened";
    return this.files.has(norm(url)) || (this.links.has(norm(url)) && !this.actions.has(norm(url))) ? null : "with a login, only files found on pages already read can be downloaded";
  }
  foundOn(/** @type {string} */ url) {
    return this.files.get(norm(url)) ?? this.links.get(norm(url));
  }
  /** @param {{ links: {url: string, text: string}[], images: {url: string}[] }} page @param {string} pageUrl */
  learn(page, pageUrl) {
    for (const l of page.links) {
      if (ACTION_LINK.test(l.text)) this.actions.add(norm(l.url));
      if (!this.links.has(norm(l.url))) this.links.set(norm(l.url), pageUrl);
    }
    for (const i of page.images) if (!this.files.has(norm(i.url))) this.files.set(norm(i.url), pageUrl);
  }
}
const norm = (/** @type {string} */ u) => {
  try {
    const x = new URL(u);
    x.hash = "";
    return x.href;
  } catch {
    return u;
  }
};
const safeHost = (/** @type {string} */ u) => {
  try {
    return new URL(u).hostname;
  } catch {
    return "?";
  }
};
const safePath = (/** @type {string} */ u) => {
  try {
    const x = new URL(u);
    return decodeURIComponent((x.pathname + x.search).replace(/\+/g, " "));
  } catch {
    return u;
  }
};

/**
 * Get a file found on a page. The login is used on the site itself and on hosts
 * the user allowed; everywhere else, after redirects too, the request is
 * anonymous. Needs a yes first -> { needs: host }.
 * @param {string} start
 * @param {{
 *   own: (url: string) => boolean, hasLogin: (host: string) => Promise<boolean>, referrer: string,
 *   withLogin: (url: string, referrer?: string) => Promise<any>, anonymous: (url: string, referrer?: string) => Promise<any>,
 * }} o
 * @returns {Promise<{ needs: string } | { needs?: undefined, url: string, contentType: string, disposition: string, body: Buffer }>}
 */
export async function getFile(start, { own, hasLogin, referrer, withLogin, anonymous }) {
  let url = start;
  /** Hosts asked without the login, in order. @type {Set<string>} */
  const outside = new Set();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const mine = own(url);
    if (!mine) outside.add(new URL(url).hostname);
    // Other sites learn where the link was, not the full address of the page.
    const from = new URL(url).origin === new URL(referrer).origin ? referrer : `${new URL(referrer).origin}/`;
    let r;
    let error;
    try {
      r = await (mine ? withLogin : anonymous)(url, from);
    } catch (err) {
      error = /** @type {Error} */ (err);
    }
    if (r?.location) {
      const next = new URL(r.location, url);
      if (url.startsWith("https:") && next.protocol !== "https:") throw new Error("blocked: redirect from https to http");
      if (own(next.href) && ACTION_LINK.test(safePath(next.href))) throw new Error("the link leads to an action (log out, delete, ...) and was not followed");
      url = next.href;
      continue;
    }
    const refused = error ? /^HTTP 40[13]$/.test(error.message) : /html/i.test(r.contentType) && !/\.x?html?$/i.test(new URL(start).pathname);
    if (refused) {
      // A 401/403 comes from the host that needs the login. A login page usually
      // means that an earlier host sent us to a sign-in service.
      const order = error && !mine ? [new URL(url).hostname, ...outside] : outside;
      for (const h of order) if (await hasLogin(h)) return { needs: h };
    }
    if (error) throw error;
    return { url, contentType: r.contentType, disposition: r.disposition, body: r.body };
  }
  throw new Error("too many redirects");
}

/** Rendered page -> the structure fetch_page works with. */
export function toPage(/** @type {{url: string, html: string, images: any[]}} */ r) {
  const page = readHtml(r.html, r.url);
  const shown = new Map(r.images.map((i) => [i.url, i]));
  for (const i of page.images) i.size ||= shown.get(i.url)?.size ?? "";
  const known = new Set(page.images.map((i) => i.url));
  for (const i of r.images) {
    if (known.has(i.url)) continue;
    known.add(i.url);
    page.images.push({ ...i, section: "" });
  }
  return { ...page, stylesheets: [] }; // computed styles already cover backgrounds
}

// ---- server (detached process) ----------------------------------------------

/** @param {string} dir */
export async function runLoginBrowser(dir) {
  const meta = readJson(path.join(dir, "meta.json"));
  const test = process.env.QWEN_WEB_TEST_ALLOW_LOOPBACK === "1";
  const rules = new SiteRules(meta.url);
  const allowed = test ? () => true : isPublicAddress;
  const chrome = await Chrome.launch({ profileDir: path.join(dir, "profile"), headless: test, throwaway: test, startUrl: meta.url, allowed });
  /** Further hosts the user allowed for downloads. @type {Set<string>} */
  const granted = new Set();
  let grantAll = false;
  /** Hosts that really turned out to need the login; nothing else can be asked for. @type {Set<string>} */
  const waiting = new Set();
  // In tests the window is headless, so there is no user and no real login.
  const askUser = test ? async () => JSON.parse(process.env.QWEN_WEB_TEST_CONSENT ?? '{"allow":[],"all":false,"stop":true}') : askLoginUse;
  /** @type {net.Server | undefined} */
  let server;
  let approved = false;
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    server?.close();
    closeDialogs();
    await chrome.close().catch(() => {});
    removeProfile(dir);
    process.exit(0);
  };
  for (const s of /** @type {const} */ (["SIGTERM", "SIGINT", "SIGHUP"])) process.on(s, stop);
  chrome.exited.then(stop); // closing the window logs out

  /** @type {Promise<any>} */
  let queue = Promise.resolve();
  const srv = (server = net.createServer((sock) => {
    let buf = "";
    sock.on("error", () => {});
    sock.on("data", (d) => {
      buf += d;
      if (buf.length > 1e5) return sock.destroy();
      if (!buf.includes("\n")) return;
      const line = buf.split("\n")[0];
      buf = "";
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return sock.destroy();
      }
      // One page at a time. Control messages and questions must not wait for that.
      const work = ["page", "file"].includes(msg.op) ? (queue = queue.then(() => answer(msg), () => answer(msg))) : answer(msg);
      work.then(
        ({ body, ...r }) => {
          sock.write(JSON.stringify({ ok: true, ...r, length: body?.length ?? 0 }) + "\n");
          sock.end(body);
        },
        (e) => sock.end(JSON.stringify({ ok: false, error: e.message }) + "\n")
      );
    });
  }));
  /** @type {Promise<any>} */
  let asking = Promise.resolve();
  const consent = async (/** @type {Record<string, number>} */ hosts) => {
    const open = Object.fromEntries(Object.entries(hosts ?? {}).filter(([h]) => waiting.has(h) && !granted.has(h) && !grantAll).map(([h, n]) => [h, Number(n) || 1]));
    if (!Object.keys(open).length) return { stop: false };
    const a = await askUser(rules.site, open);
    grantAll ||= a.all;
    for (const h of a.allow) if (h in open) granted.add(h);
    return { stop: a.stop };
  };
  const answer = async (/** @type {any} */ m) => {
    if (m.op === "ping") return { approved };
    if (m.op === "approve") return { approved: (approved = true) };
    if (m.op === "stop") return setTimeout(stop, 20), {};
    if (!approved) throw new Error("the login was not confirmed");
    // A further address given by the user for the same site (sent by the launcher only).
    if (m.op === "allow") {
      if (!onSite(String(m.url), rules.site)) throw new Error(`not a page of ${rules.site}`);
      rules.links.set(norm(String(m.url)), String(m.url));
      return {};
    }
    if (m.op === "page") {
      const why = rules.page(String(m.url));
      if (why) throw new Error(why);
      const r = await chrome.readPage(String(m.url), rules.load);
      const page = toPage(r);
      rules.learn(page, r.url);
      return { url: r.url, status: r.status, page };
    }
    if (m.op === "file") {
      const why = rules.file(String(m.url));
      if (why) throw new Error(why);
      const maxBytes = Number(m.maxBytes);
      const r = await getFile(String(m.url), {
        own: (u) => grantAll || onSite(u, rules.site) || granted.has(new URL(u).hostname),
        hasLogin: (h) => chrome.hasLogin(h),
        referrer: rules.foundOn(String(m.url)) ?? meta.url,
        withLogin: (u, referrer) => (checkWebUrl(u, allowed), chrome.fetchHop(u, { maxBytes, referrer })),
        anonymous: (u, referer) => httpHop(u, { maxBytes, timeoutMs: 300000, referer, allowed }),
      });
      if (r.needs) waiting.add(r.needs);
      return r;
    }
    if (m.op === "consent") return (asking = asking.then(() => consent(m.hosts), () => consent(m.hosts)));
    throw new Error("unknown request");
  };
  await new Promise((r) => srv.listen(path.join(dir, "s"), () => r(null)));
  fs.chmodSync(path.join(dir, "s"), 0o600);
  const me = processIdentity(process.pid);
  writeJsonAtomic(path.join(dir, "meta.json"), { ...meta, process: me ? { pid: process.pid, started: me.started, marker: MARKER } : null });

  const born = Date.now();
  setInterval(() => {
    if (Date.now() - born > (approved ? MAX_AGE_MS : UNCONFIRMED_MS) || (meta.owner && !isSameProcess(meta.owner)) || !fs.existsSync(dir)) stop();
  }, 10000);
}

// ---- client -----------------------------------------------------------------

/**
 * @param {string} dir @param {any} msg @param {{ timeoutMs?: number }} [o]
 * @returns {Promise<any>}
 */
export function ask(dir, msg, { timeoutMs = 320000 } = {}) {
  return new Promise((ok, no) => {
    const sock = net.connect(path.join(dir, "s"));
    const gone = () => no(new Error("the login window was closed; start again and log in"));
    sock.setTimeout(timeoutMs, () => sock.destroy(new Error("timeout")));
    /** @type {Buffer[]} */
    const chunks = [];
    sock.on("error", gone);
    sock.on("data", (/** @type {Buffer} */ d) => chunks.push(d));
    sock.on("close", () => {
      const all = Buffer.concat(chunks);
      const i = all.indexOf(10);
      if (i < 0) return gone();
      const head = JSON.parse(all.subarray(0, i).toString("utf8"));
      if (!head.ok) return no(new Error(head.error));
      const body = all.subarray(i + 1);
      if (head.length !== body.length) return no(new Error("the download was cut off"));
      ok({ ...head, body });
    });
    sock.write(JSON.stringify(msg) + "\n");
  });
}

/** The Claude Code process this command runs under, so the window ends with it. */
function owningClaude() {
  let pid = process.ppid;
  for (let i = 0; i < 12 && pid > 1; i++) {
    const [ppid, ...cmd] = spawnSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim().split(/\s+/);
    if (/(^|\/)claude(\.exe)?$|\/claude\/versions\//.test(cmd.join(" "))) {
      const id = processIdentity(pid);
      return id ? { pid, started: id.started, marker: "claude" } : null;
    }
    pid = Number(ppid);
  }
  return null;
}

/** A little longer than the dialog of the other job stays open. */
const WAIT_FOR_LOGIN_MS = 330000;

export function loginSupported() {
  if (process.env.QWEN_WEB_TEST_ALLOW_LOOPBACK === "1") return findChrome() ? null : "Google Chrome was not found";
  if (process.platform !== "darwin" || process.env.QWEN_PLUGIN_NO_GUI) return "--login needs macOS with a desktop";
  return findChrome() ? null : "--login needs Google Chrome";
}

/**
 * Reuse the window of this session and site, or open one and wait for the user.
 * @param {{ url: string, session: string, confirm: (host: string) => "ok"|"cancelled"|"unavailable" }} o
 * @returns {Promise<{ dir: string, site: string, reused: boolean }>}
 */
export async function openLogin({ url, session, confirm }) {
  sweepLogins();
  const site = siteOf(url);
  ensurePrivateDir(root());
  const dir = dirFor(session, site);
  // Creating the folder is the lock: whoever succeeds opens the window, and
  // other jobs of the session wait for the same login.
  const until = Date.now() + WAIT_FOR_LOGIN_MS;
  for (let seen = false; ; ) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
      if (!seen) break;
      fs.rmdirSync(dir);
      throw new Error("the login was cancelled, so nothing was started");
    } catch (err) {
      if (/** @type {any} */ (err).code !== "EEXIST") throw err;
    }
    const p = await ask(dir, { op: "ping" }, { timeoutMs: 3000 }).catch(() => null);
    if (p?.approved) {
      // Only a start address the window already knows can be opened.
      await ask(dir, { op: "allow", url }, { timeoutMs: 3000 });
      return { dir, site, reused: true };
    }
    const meta = readJson(path.join(dir, "meta.json"));
    const age = Date.now() - (fs.statSync(dir, { throwIfNoEntry: false })?.birthtimeMs ?? Date.now());
    if (p) seen = true;
    // The command that opened it is gone, so nobody will confirm this window.
    if (meta?.opener ? !isSameProcess(meta.opener) : age > 5000) {
      await closeLogin(dir);
      seen = false;
      continue;
    }
    if (Date.now() > until) throw new Error("another job is still waiting for this login; finish it and try again");
    await new Promise((r) => setTimeout(r, 500));
  }
  ensurePrivateDir(dir);
  ensurePrivateDir(path.join(dir, "profile"));
  const me = processIdentity(process.pid);
  writeJsonAtomic(path.join(dir, "meta.json"), { url, site, session, owner: owningClaude(), opener: me ? { pid: me.pid, started: me.started, marker: "" } : null });
  const child = spawn(process.execPath, [SERVER, dir], { detached: true, stdio: "ignore", cwd: "/" });
  child.unref();
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    await new Promise((r) => setTimeout(r, 200));
    up = await ask(dir, { op: "ping" }, { timeoutMs: 2000 }).then(() => true, () => false);
  }
  if (!up) {
    removeProfile(dir);
    throw new Error("the login window could not be opened");
  }
  const answer = confirm(site);
  if (answer !== "ok") {
    await closeLogin(dir);
    throw new Error(answer === "cancelled" ? "the login was cancelled, so nothing was started" : "no dialog could be opened to confirm the login");
  }
  await ask(dir, { op: "approve" }, { timeoutMs: 3000 });
  return { dir, site, reused: false };
}

/** Close one window and delete its data. */
export async function closeLogin(/** @type {string} */ dir) {
  const meta = readJson(path.join(dir, "meta.json"));
  if (!(await ask(dir, { op: "stop" }, { timeoutMs: 3000 }).then(() => true, () => false)) && meta?.process && isSameProcess(meta.process)) {
    try {
      process.kill(meta.process.pid, "SIGTERM");
    } catch {}
  }
  for (let i = 0; i < 50 && fs.existsSync(dir); i++) await new Promise((r) => setTimeout(r, 100));
  if (!meta?.process || !isSameProcess(meta.process)) removeProfile(dir);
}

const loginDirs = () => {
  try {
    return fs.readdirSync(root()).filter((n) => /^[0-9a-f]{12}$/.test(n)).map((n) => path.join(root(), n));
  } catch {
    return [];
  }
};

/** Close the windows of one session, or all. @returns {Promise<string[]>} the sites */
export async function closeLogins(/** @type {string | null} */ session = null) {
  const dirs = loginDirs().filter((d) => !session || readJson(path.join(d, "meta.json"))?.session === session);
  const sites = dirs.map((d) => readJson(path.join(d, "meta.json"))?.site ?? "?");
  await Promise.all(dirs.map(closeLogin));
  return sites;
}

/** Delete what a crashed login window left behind. */
export function sweepLogins() {
  for (const d of loginDirs()) {
    const meta = readJson(path.join(d, "meta.json"));
    const starting = Date.now() - (fs.statSync(d, { throwIfNoEntry: false })?.mtimeMs ?? 0) < 60000;
    if (meta?.process ? !isSameProcess(meta.process) : !starting) removeProfile(d);
  }
}

/** @param {string} site @returns {"ok"|"cancelled"|"unavailable"} */
export function confirmLogin(site, { timeoutSeconds = 300 } = {}) {
  if (process.platform !== "darwin" || process.env.QWEN_PLUGIN_NO_GUI) return "unavailable";
  const text = [
    `Log in to ${site} in the new Chrome window, then click Continue.`,
    "",
    `Qwen can then open pages and download files on ${site} with your login. It cannot click, type or send anything, and it never sees your password or cookies.`,
    "",
    "The login is deleted when this Claude Code session ends, or when you close that window.",
  ].join("\n");
  const script = [
    "on run argv",
    `set r to display dialog (item 1 of argv) with title "Qwen Plugin" buttons {"Cancel", "Continue"} default button "Continue" cancel button "Cancel" with icon note giving up after ${timeoutSeconds}`,
    "if gave up of r then return \"timeout\"",
    "return button returned of r",
    "end run",
  ];
  const r = spawnSync("/usr/bin/osascript", [...script.flatMap((l) => ["-e", l]), text], { encoding: "utf8", timeout: (timeoutSeconds + 10) * 1000 });
  if (r.status === 0) return r.stdout.trim() === "Continue" ? "ok" : "cancelled";
  return /-128|User canceled/i.test(r.stderr || "") ? "cancelled" : "unavailable";
}
