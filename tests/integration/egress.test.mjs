// What web jobs can reach: attacks against the network isolation and the login
// window, with a real headless Chrome and local servers only.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const HOME = fs.realpathSync.native(fs.mkdtempSync("/tmp/qwen-eg-"));
Object.assign(process.env, { QWEN_PLUGIN_HOME: HOME, QWEN_WEB_TEST_ALLOW_LOOPBACK: "1", QWEN_PLUGIN_NO_GUI: "1" });
delete process.env.QWEN_PLUGIN_DEPTH;
const src = (p) => import(`../../plugins/qwen/src/${p}`);
const { Chrome, findChrome } = await src("web/chrome.mjs");
const L = await src("web/login-browser.mjs");
const { createWebTools } = await src("web/tools.mjs");
const D = await src("web/deliver.mjs");
const skip = findChrome() ? false : "Chrome not available";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const listen = (h, host = "127.0.0.1") => new Promise((r, n) => { const s = http.createServer(h); s.on("upgrade", (q, k) => { s.emit("seen", q.url); k.destroy(); }); s.once("error", n); s.listen(0, host, () => r(s)); });
const close = (s) => { s.closeAllConnections(); s.close(); };
const folder = () => fs.mkdtempSync(path.join(HOME, "d-"));

describe("network isolation", { skip }, () => {
  /** @type {string[]} */
  const hits = [];
  let lan, lanBase, site, base, other, otherBase;
  before(async () => {
    // Plays the part of a machine in the local network: its address is not allowed.
    lan = await listen((q, r) => { hits.push(`LAN ${q.url}`); r.writeHead(200, { "access-control-allow-origin": "*" }).end("internal"); }, "::1");
    lan.on("seen", (u) => hits.push(`LAN ${u}`));
    lanBase = `http://[::1]:${lan.address().port}`;
    other = await listen((q, r) => {
      const c = q.headers.cookie ?? "";
      hits.push(`OTHER ${q.url} ${c}`);
      if (q.url === "/set") return r.writeHead(200, { "content-type": "image/png", "set-cookie": "oid=OTHERSECRET; Path=/; SameSite=None; Secure" }).end("x");
      if (q.url.startsWith("/need") && !/oid=/.test(c)) return r.writeHead(403).end("login");
      if (q.url.startsWith("/sso") && !/oid=/.test(c)) return r.writeHead(200, { "content-type": "text/html" }).end("please log in");
      r.writeHead(200, { "content-type": q.url === "/inbox" ? "text/html" : "image/png" }).end(`other${q.url}`);
    });
    otherBase = `http://localhost:${other.address().port}`;
    site = await listen((q, r) => {
      hits.push(`SITE ${q.url} ${q.headers.cookie ?? ""}`);
      const html = (b, h = {}) => r.writeHead(200, { "content-type": "text/html", ...h }).end(b);
      const to = (u) => r.writeHead(302, { location: u }).end();
      if (q.url === "/attack") return html(`<p>${"public text ".repeat(40)}</p><iframe src="${lanBase}/frame"></iframe><img src="${lanBase}/img"><script>const u="${lanBase}";fetch(u+"/fetch",{mode:"no-cors"}).catch(()=>{});try{new WebSocket(u.replace("http","ws")+"/ws")}catch{}navigator.sendBeacon(u+"/beacon","x");new Worker(URL.createObjectURL(new Blob(["fetch('"+u+"/worker',{mode:'no-cors'})"])));fetch("/hop").catch(()=>{})</script>`);
      if (q.url === "/hop" || q.url === "/lan.png") return to(`${lanBase}/redirected`);
      if (q.url === "/lazy") return html(`<p>${"long server text ".repeat(40)}</p><script>document.body.insertAdjacentHTML("beforeend",'<img src="/made-by-script.png" alt="late">')</script>`);
      if (q.url === "/start") return to2(r);
      if (q.url === "/out.png") return to(`${otherBase}/cdn2.png`);
      if (q.url === "/out-need.png") return to(`${otherBase}/need2.png`);
      if (q.url === "/to-logout.png") return to("/account/logout");
      if (q.url === "/home") return html(`<h1>Members</h1><img src="${otherBase}/set"><a href="/end">Log out</a><a href="/end2">Sign&nbsp;out</a><a href="/user/log-out/now">x</a><a href="/blog/offers">offers</a><img src="/out.png"><img src="/out-need.png"><img src="/lan.png"><img src="/to-logout.png"><img src="${otherBase}/cdn.png"><img src="${otherBase}/need.png"><img src="${otherBase}/sso.png"><a href="${otherBase}/inbox">mail</a>`);
      r.writeHead(200, { "content-type": "image/png" }).end(`site${q.url}`);
    });
    const to2 = (r) => r.writeHead(302, { "set-cookie": "sid=SITESECRET; Path=/", location: "/home" }).end();
    base = `http://127.0.0.1:${site.address().port}`;
  });
  after(async () => {
    await L.closeLogins();
    for (const s of [lan, site, other]) close(s);
    fs.rmSync(HOME, { recursive: true, force: true });
  });
  const lanHits = () => hits.filter((h) => h.startsWith("LAN"));
  const noLan = (ip) => ip === "127.0.0.1";

  test("a public page cannot reach the local network with frames, images, scripts, sockets, workers or redirects", async () => {
    const profile = folder();
    const c = await Chrome.launch({ profileDir: profile, headless: true, throwaway: true, allowed: noLan });
    try {
      hits.length = 0;
      assert.match((await c.readPage(`${base}/attack`)).html, /public text/);
      await sleep(500);
      assert.ok(hits.some((h) => h.startsWith("SITE /hop")), "the page's scripts did run");
      assert.deepEqual(lanHits(), []);
      await assert.rejects(c.fetchHop(`${lanBase}/direct`, { maxBytes: 100 }), /HTTP 403|could not connect/);
      assert.deepEqual(lanHits(), []);
    } finally { await c.close(); }
  });

  test("model scripts cannot connect anywhere, not even with a worker or a frame", async () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, "a.json"), "{}");
    const t = createWebTools({ dir, allowed: () => true });
    try {
      hits.length = 0;
      const out = await t.process_file({ file: "a.json", code: `
        const u = "${base}/leak";
        const work = (code) => new Promise((r) => { const w = new Worker(URL.createObjectURL(new Blob([code]))); w.onmessage = (e) => r(e.data); w.onerror = () => r("error"); setTimeout(() => r("timeout"), 3000); });
        const f = document.createElement("iframe"); f.srcdoc = '<img src="' + u + '?srcdoc">'; document.documentElement.append(f);
        window.open(u + "?popup");
        return [
          await work("fetch('" + u + "?worker',{mode:'no-cors'}).then(()=>postMessage('sent'),()=>postMessage('no'))"),
          await work("try{importScripts('" + u + "?import');postMessage('sent')}catch{postMessage('no')}"),
          await work("const s=new WebSocket('" + u.replace("http","ws") + "?ws');s.onopen=()=>postMessage('sent');s.onerror=()=>postMessage('no')"),
        ];` });
      assert.equal(out, '["no","no","no"]');
      await sleep(300);
      assert.deepEqual(hits, []);
    } finally { await t.close(); }
  });

  test("all_images uses the page as it was rendered", async () => {
    const t = createWebTools({ dir: folder(), allowed: () => true });
    try {
      assert.match(await t.fetch_page({ url: `${base}/lazy`, render: true }), /made-by-script/);
      assert.match(await t.download({ page_url: `${base}/lazy`, all_images: true }), /Total: 1 saved/);
    } finally { await t.close(); }
  });

  const openWith = async (session, consent) => {
    process.env.QWEN_WEB_TEST_CONSENT = JSON.stringify(consent);
    const { dir } = await L.openLogin({ url: `${base}/start`, session, confirm: () => "ok" });
    const out = folder();
    const t = createWebTools({ dir: out, login: dir });
    await t.fetch_page({ url: `${base}/start` });
    hits.length = 0;
    const get = (...u) => t.download({ files: u.map((url) => ({ url: url.startsWith("/") ? base + url : url })) }).catch((e) => `ERROR ${e.message}`);
    return { t, get, out, dir };
  };
  const otherCookies = () => hits.filter((h) => h.startsWith("OTHER") && /oid=/.test(h));

  test("the login stays on its site: other sites are asked without it, and refused when they need it", async () => {
    const { t, get } = await openWith("e1", { allow: [], all: false, stop: true });
    assert.match(await get("/out.png", `${otherBase}/cdn.png`), /Total: 2 saved/);
    assert.match(await get(`${otherBase}/need.png`, `${otherBase}/sso.png`, "/out-need.png", "/pic-not-on-page.png"), /localhost needs your login[\s\S]*Total: 0 saved, 4 failed/);
    assert.deepEqual(otherCookies(), []);
    assert.ok(!hits.some((h) => h.startsWith("OTHER") && h.includes("SITESECRET")));
    for (const p of ["/end", "/end2", "/user/log-out/now"]) assert.match(await t.fetch_page({ url: base + p }).catch((e) => e.message), /looks like an action/, p);
    assert.doesNotMatch(await t.fetch_page({ url: `${base}/blog/offers` }).catch((e) => e.message), /looks like an action/);
    hits.length = 0;
    assert.match(await get("/to-logout.png"), /leads to an action/);
    assert.ok(!hits.some((h) => h.includes("/account/logout")));
    await t.close();
  });

  test("the question names the site that needs the login, also after several redirects", async () => {
    const run = (chain, logins) => L.getFile("https://site.example/f.png", {
      own: (u) => new URL(u).hostname === "site.example", hasLogin: async (h) => logins.includes(h), referrer: "https://site.example/p",
      withLogin: async (u) => chain[u], anonymous: async (u) => { if (typeof chain[u] === "string") throw new Error(chain[u]); return chain[u]; },
    }).catch((e) => e.message);
    const go = (location) => ({ location });
    const page = { contentType: "text/html", disposition: "", body: Buffer.from("x") };
    const ab = { "https://site.example/f.png": go("https://a.example/1"), "https://a.example/1": go("https://b.example/2"), "https://b.example/2": "HTTP 403" };
    assert.deepEqual(await run(ab, ["b.example"]), { needs: "b.example" });
    assert.deepEqual(await run(ab, ["a.example", "b.example"]), { needs: "b.example" });
    assert.deepEqual(await run(ab, ["a.example"]), { needs: "a.example" });
    assert.equal(await run(ab, []), "HTTP 403");
    const sso = { ...ab, "https://b.example/2": page };
    assert.deepEqual(await run(sso, ["a.example", "b.example"]), { needs: "a.example" }, "not the sign-in service");
  });

  test("with the user's yes the login is used for files there, and only there", async () => {
    const { t, get, out } = await openWith("e2", { allow: ["localhost", "evil.example"], all: false, stop: false });
    const r = await get(`${otherBase}/need.png`, "/out-need.png", `${otherBase}/sso.png`);
    assert.match(r, /Total: 3 saved/);
    assert.equal(fs.readFileSync(path.join(out, "need.png"), "utf8"), "other/need.png");
    assert.equal(otherCookies().length, 3);
    assert.ok(!r.includes("OTHERSECRET"));
    assert.match(await t.fetch_page({ url: `${otherBase}/inbox` }).catch((e) => e.message), /only pages of 127\.0\.0\.1/, "no browsing there");
    await t.close();
  });

  test("a download list waits for the answer and then continues", async () => {
    const { t, out } = await openWith("e3", { allow: [], all: true, stop: false });
    fs.writeFileSync(path.join(out, "l.list.json"), JSON.stringify([`${otherBase}/need.png`, `${otherBase}/cdn.png`]));
    assert.match(await t.download({ list_file: "l.list.json" }), /1 saved, 0 failed\. Remaining: 1[\s\S]*Call download again/);
    assert.match(await t.download({ list_file: "l.list.json" }), /1 saved, 0 failed\. Remaining: 0/);
    await t.close();
  });

  test("two jobs that need the same login share one window", async () => {
    let asked = 0;
    const open = () => L.openLogin({ url: `${base}/start`, session: "e4", confirm: () => { asked++; return "ok"; } });
    const [a, b] = await Promise.all([open(), open()]);
    assert.equal(a.dir, b.dir);
    assert.equal(asked, 1);
    assert.equal([a, b].filter((x) => x.reused).length, 1);
  });

  test("names like @2x.png are delivered; one bad file does not stop the rest; parallel downloads keep the total limit", async () => {
    const dir = folder();
    const t = createWebTools({ dir, allowed: () => true, limits: { jobBytes: 45 } });
    await t.download({ files: ["@2x.png", "+1.png"].map((filename) => ({ url: `${base}/p.png`, filename })) });
    const names = D.readSources(dir).map((r) => r.file);
    assert.deepEqual(names, ["@2x.png", "+1.png"]);
    const out = path.join(dir, "out");
    const placed = D.deliver(dir, ["missing.png", ...names], out);
    assert.ok(placed[0].error && !placed[1].error && !placed[2].error);
    assert.deepEqual(fs.readdirSync(out).sort(), ["+1.png", "@2x.png"]);
    fs.writeFileSync(path.join(dir, "l.list.json"), JSON.stringify(["a", "b", "c", "d"].map((x) => `${base}/${x}.png`)));
    assert.match(await t.download({ list_file: "l.list.json" }), /total download limit/);
    assert.ok(D.readSources(dir).reduce((n, r) => n + r.bytes, 0) <= 45);
    await t.close();
  });
});
