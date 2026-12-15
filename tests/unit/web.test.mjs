import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { isPublicAddress, checkWebUrl, guardedLookup } from "../../plugins/qwen/src/web/net-guard.mjs";
import { withProgressLimit } from "../../plugins/qwen/src/web/progress.mjs";
import { checkWebUrl as checkUrl } from "../../plugins/qwen/src/web/net-guard.mjs";
import { cocosUuid } from "../../plugins/qwen/src/web/chrome.mjs";
import { httpGet } from "../../plugins/qwen/src/web/fetch.mjs";
import { readHtml } from "../../plugins/qwen/src/web/html.mjs";
import { chooseName, safeFileName } from "../../plugins/qwen/src/web/download.mjs";
import { createWebTools } from "../../plugins/qwen/src/web/tools.mjs";
import { deliver, readSources, resolveOutDir } from "../../plugins/qwen/src/web/deliver.mjs";
import { buildProfile } from "../../plugins/qwen/src/permissions/profiles.mjs";
import { defaultConfig } from "../../plugins/qwen/src/config/config.mjs";
import { buildTaskPrompt } from "../../plugins/qwen/src/prompts/builder.mjs";

const any = () => true;
const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "qwen-web-")));
async function site(handler) {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${s.address().port}`, close: () => { s.closeAllConnections(); s.close(); } };
}

describe("web address guard", () => {
  test("only public addresses", () => {
    for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) assert.equal(isPublicAddress(a), true, a);
    for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.100.1.1", "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "2002:7f00:1::", "x"]) assert.equal(isPublicAddress(a), false, a);
  });
  test("other spellings of loopback, schemes and credentials are refused", () => {
    for (const u of ["http://127.1/", "http://2130706433/", "http://0x7f.1/", "http://[::1]/", "http://[::ffff:7f00:1]/", "file:///etc/passwd", "ftp://example.com/", "https://u:p@example.com/", "nope"]) assert.throws(() => checkWebUrl(u), undefined, u);
  });
  test("a host name that resolves to loopback is refused at connect time", async () => {
    await assert.rejects(new Promise((ok, no) => guardedLookup()("localhost", {}, (e) => (e ? no(e) : ok()))), /not a public internet address/);
    await assert.rejects(httpGet("http://localhost:1/", { maxBytes: 10 }), /blocked/);
  });
  test("a redirect to an internal address is refused", async () => {
    const s = await site((q, r) => r.writeHead(302, { location: "http://169.254.169.254/latest" }).end());
    try {
      await assert.rejects(httpGet(s.url, { maxBytes: 10, allowed: (ip) => ip === "127.0.0.1" }), /169\.254\.169\.254 is not a public/);
    } finally { s.close(); }
  });
});

describe("httpGet limits", () => {
  test("size is limited after decompression, also without content-length", async () => {
    const s = await site((q, r) => q.url === "/bomb" ? r.writeHead(200, { "content-encoding": "gzip" }).end(zlib.gzipSync(Buffer.alloc(5e6))) : (r.write("x".repeat(600)), r.end("x".repeat(600))));
    try {
      await assert.rejects(httpGet(`${s.url}/bomb`, { maxBytes: 1e6, allowed: any }), /larger than/);
      await assert.rejects(httpGet(`${s.url}/`, { maxBytes: 1000, allowed: any }), /larger than/);
    } finally { s.close(); }
  });
  test("errors, timeouts, loops and cut-off files fail", async () => {
    const s = await site((q, r) => {
      if (q.url === "/404") r.writeHead(404).end();
      else if (q.url === "/loop") r.writeHead(302, { location: "/loop" }).end();
      else if (q.url === "/cut") { r.writeHead(200, { "content-length": "100" }); r.write("abc"); setTimeout(() => r.destroy(), 20); }
    });
    try {
      await assert.rejects(httpGet(`${s.url}/404`, { maxBytes: 10, allowed: any }), /HTTP 404/);
      await assert.rejects(httpGet(`${s.url}/loop`, { maxBytes: 10, allowed: any }), /too many redirects/);
      await assert.rejects(httpGet(`${s.url}/cut`, { maxBytes: 1000, allowed: any }));
      await assert.rejects(httpGet(`${s.url}/hang`, { maxBytes: 10, timeoutMs: 100, allowed: any }), /timed out/);
    } finally { s.close(); }
  });
});

test("readHtml: text, sections, links, and images in all common forms", () => {
  const p = readHtml(`<html><head><title>A &amp; B</title><meta property="og:image" content="/og.jpg"></head><body><script>var x="<img src=/no.png>"</script>
<h2>Red &#x9418;</h2><p>Hello<br>world</p><a href="/full.jpg"><img src="t.jpg" alt="red bell" width=10 height=20></a>
<img data-src="lazy.png" src="data:image/gif;base64,AA"><picture><source srcset="s.webp 400w, l.webp 1600w"></picture><img src="/a.png?x=1&amp;y=2"><a href="javascript:alert(1)">bad</a></body></html>`, "https://ex.com/dir/page");
  assert.equal(p.title, "A & B");
  assert.match(p.text, /## Red 鐘\n+Hello\nworld/);
  assert.deepEqual(p.images.map((i) => i.url), ["https://ex.com/og.jpg", "https://ex.com/dir/t.jpg", "https://ex.com/dir/lazy.png", "https://ex.com/dir/l.webp", "https://ex.com/a.png?x=1&y=2"]);
  assert.deepEqual({ ...p.images[1], url: 0 }, { url: 0, alt: "red bell", size: "10x20", section: "Red 鐘" });
  assert.deepEqual(p.links.map((l) => l.url), ["https://ex.com/full.jpg"]);
});

describe("download names", () => {
  test("no folders, hidden files or control characters", () => {
    for (const [a, b] of [["../../etc/passwd", "passwd"], [".bashrc", "bashrc"], ["a‮gnp.exe", "agnp.exe"], ["..\\x.png", "x.png"], ["紅鐘.png", "紅鐘.png"], ["..", ""]]) assert.equal(safeFileName(a), b);
    assert.ok(Buffer.byteLength(safeFileName(`${"鐘".repeat(300)}.png`)) < 200);
  });
  test("real image type wins, missing extensions are filled in, active names are defused", () => {
    const n = (url, contentType, wanted, disposition = "") => chooseName({ url, contentType, disposition, wanted });
    assert.equal(n("https://x/a.jpg", "image/webp", undefined), "a.webp");
    assert.equal(n("https://x/img?id=1", "image/png; x", "red bell"), "red bell.png");
    assert.equal(n("https://x/a.jpeg", "image/jpeg", undefined), "a.jpeg");
    assert.equal(n("https://x/d", "application/octet-stream", "kit", "attachment; filename=\"pack.zip\""), "kit.zip");
    assert.equal(n("https://x/CLAUDE.md", "text/plain", undefined), "downloaded-CLAUDE.md");
    assert.equal(n("https://x/a.txt", "text/plain", "sources.csv"), "downloaded-sources.csv");
  });
});

describe("web tools", () => {
  test("downloads are logged with their source, never overwrite, and partial failure is reported", async () => {
    const s = await site((q, r) => (q.url.startsWith("/i") ? r.writeHead(200, { "content-type": "image/png" }).end(q.url) : r.writeHead(404).end()));
    const dir = tmp();
    try {
      const t = createWebTools({ dir, allowed: any });
      const out = await t.download({ files: [{ url: `${s.url}/i1`, filename: "bell" }, { url: `${s.url}/i2`, filename: "bell.png" }, { url: `${s.url}/gone,"x"` }] });
      assert.match(out, /saved bell\.png[\s\S]*saved bell-2\.png[\s\S]*FAILED .*HTTP 404[\s\S]*Total: 2 saved, 1 failed/);
      assert.equal(fs.readFileSync(path.join(dir, "bell.png"), "utf8"), "/i1");
      assert.equal(fs.statSync(path.join(dir, "bell.png")).mode & 0o777, 0o600);
      const rows = readSources(dir);
      assert.deepEqual(rows.map((r) => [r.file, r.error]), [["bell.png", ""], ["bell-2.png", ""], ["", "HTTP 404"]]);
      assert.equal(rows[0].url, `${s.url}/i1`);
      await assert.rejects(t.download({ files: [{ url: `${s.url}/gone` }] }), /HTTP 404/);
      const limited = createWebTools({ dir, allowed: any, limits: { jobFiles: 1 } });
      assert.match(await limited.download({ files: [{ url: `${s.url}/i3` }, { url: `${s.url}/i4` }] }), /limit of 1 files/);
    } finally { s.close(); }
  });
  test("all_images downloads everything on the page, including stylesheet backgrounds, minus exclusions", async () => {
    const s = await site((q, r) => {
      if (q.url === "/") r.writeHead(200, { "content-type": "text/html" }).end(`<link rel=stylesheet href=/a.css>${Array.from({ length: 25 }, (_, i) => `<img src="/p${i}.png" alt="item ${i}/x">`).join("")}<img src="/logo.png">`);
      else if (q.url === "/a.css") r.writeHead(200, { "content-type": "text/css" }).end("body{background:url(/bg.png)}");
      else r.writeHead(200, { "content-type": "image/png" }).end(q.url);
    });
    const dir = tmp();
    try {
      const t = createWebTools({ dir, allowed: any });
      assert.match(await t.fetch_page({ url: s.url }), /\/bg\.png \| alt: CSS background of body/);
      assert.match(await t.download({ page_url: s.url, all_images: true, exclude_urls: [`${s.url}/logo.png`] }), /has 27 image\(s\); downloading 26/);
      const names = fs.readdirSync(dir);
      assert.equal(names.length, 27); // 26 and the log
      assert.ok(names.includes("background-bg.png") && names.includes("item 24-x.png"), names.join());
    } finally { s.close(); }
  });
  test("long pages are paged", async () => {
    const s = await site((q, r) => r.writeHead(200, { "content-type": "text/html" }).end(`<p>${"a".repeat(30)}</p>`));
    try {
      const t = createWebTools({ dir: tmp(), allowed: any, limits: { pageChars: 20 } });
      assert.match(await t.fetch_page({ url: s.url }), /next_offset: 20 \(of 30/);
      assert.doesNotMatch(await t.fetch_page({ url: s.url, offset: 20 }), /next_offset|Images/);
    } finally { s.close(); }
  });
});

describe("delivery folder", () => {
  test("project root, home, hidden folders and links into them are refused", () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, ".git"));
    fs.symlinkSync(path.join(root, ".git"), path.join(root, "link"));
    for (const o of [".", "~", "/", ".git/hooks", ".github/workflows", "link/x", "a/node_modules/b"]) assert.throws(() => resolveOutDir(o, { cwd: root, root }), /--out/, o);
    assert.equal(resolveOutDir("assets/img", { cwd: root, root }), path.join(root, "assets/img"));
  });
  test("existing files are kept", () => {
    const [a, b] = [tmp(), tmp()];
    fs.writeFileSync(path.join(a, "x.png"), "new");
    fs.writeFileSync(path.join(b, "x.png"), "old");
    assert.equal(deliver(a, ["x.png"], b)[0].path, path.join(b, "x-2.png"));
    assert.equal(fs.readFileSync(path.join(b, "x.png"), "utf8"), "old");
  });
});

test("web profile has no write or command tools; other profiles have no web tools", () => {
  const o = { config: defaultConfig(), workDir: tmp(), stateDir: "/s" };
  assert.deepEqual(buildProfile("web", o).tools, ["Read", "Glob", "Grep", "mcp__web__fetch_page"], "reading only by default");
  const w = buildProfile("web", { ...o, webTools: ["fetch_page", "download"] });
  assert.deepEqual(w.tools, ["Read", "Glob", "Grep", "mcp__web__fetch_page", "mcp__web__download"]);
  assert.equal(w.mcpServers.web.env, undefined);
  for (const m of ["read-only", "write"]) {
    const p = buildProfile(m, o);
    assert.equal(p.mcpServers, undefined);
    assert.ok(!p.tools.some((t) => /web/i.test(t)));
  }
});

test("the research prompt does not reveal the project", () => {
  const p = buildTaskPrompt({ kind: "research", jobId: "j", task: "T", projectRoot: "/secret/proj", workDir: "/w", model: "m", mode: "web" });
  assert.match(p, /T/);
  assert.doesNotMatch(p, /secret/);
});

test("cocosUuid expands shortened asset ids", () => {
  assert.equal(cocosUuid("fcmR3XADNLgJ1ByKhqcC5Z"), "fc991dd7-0033-4b80-9d41-c8a86a702e59");
  assert.equal(cocosUuid("fc991vXADNLgJ1ByKhqcC5Z@6c48a").endsWith("@6c48a"), true);
  assert.equal(cocosUuid("fc991dd7-0033-4b80-9d41-c8a86a702e59"), "fc991dd7-0033-4b80-9d41-c8a86a702e59");
});

test("private server files are never opened", () => {
  for (const p of [".env", ".env.local", "a/.git/config", "%2eenv", ".aws/credentials", ".htpasswd"]) assert.throws(() => checkUrl(`https://example.com/${p}`), /private file/, p);
  for (const p of [".well-known/x", "env", "a.env.png", ".netlify/images?url=x", "x/.gitignore", "?u=/.env"]) assert.ok(checkUrl(`https://example.com/${p}`), p);
});

test("guessing without progress is reminded, then stopped; real work is not", async () => {
  let works = false;
  const t = withProgressLimit({
    fetch_page: async ({ url }) => { if (!works) throw new Error("HTTP 404"); return `page ${url}`; },
    download: async () => (works ? "Total: 10 saved, 1 failed." : "List: 3 entries. This call: 0 saved, 3 failed."),
    process_file: async () => "x",
  });
  for (let i = 0; i < 40; i++) assert.equal(await t.process_file({}), "x", "scripts alone are never limited");
  works = true;
  await t.download({});
  works = false;
  for (let i = 0; i < 3; i++) await assert.rejects(t.fetch_page({ url: `u${i}` }), /^Error: HTTP 404$/);
  for (let i = 0; i < 4; i++) assert.equal(await t.process_file({}), "x");
  assert.match(await t.process_file({}), /Stop guessing/);
  works = true;
  await t.fetch_page({ url: "new" });
  assert.equal(await t.process_file({}), "x", "progress resets the count");
  works = false;
  for (let i = 0; i < 14; i++) await t.download({}).catch(() => {});
  works = true;
  await assert.rejects(t.process_file({}), /switched off/);
  await assert.rejects(t.download({}), /switched off/);
});
