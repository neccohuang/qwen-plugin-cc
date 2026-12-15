import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { approvalText, askForDomains, checkDomains } from "../../plugins/qwen/src/permissions/domain-approval.mjs";
import { buildProfile, protectedSecrets, deniedWrites } from "../../plugins/qwen/src/permissions/profiles.mjs";
import { defaultConfig } from "../../plugins/qwen/src/config/config.mjs";
import { systemGuard } from "../../plugins/qwen/src/prompts/builder.mjs";
import { readCss, readHtml } from "../../plugins/qwen/src/web/html.mjs";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "qwen-dom-")));

describe("--allow-domain", () => {
  test("only exact public host names", () => {
    assert.deepEqual(checkDomains(["Registry.npmjs.org", "a.example.com,b.example.com", "registry.npmjs.org."]), ["registry.npmjs.org", "a.example.com", "b.example.com"]);
    for (const d of ["*.npmjs.org", "*", "com", "localhost", "127.0.0.1", "x.local", "https://a.com", "a.com/x", "a.com:80", "a b.com", "a.com\nb", "::1", "bаd.com"]) assert.throws(() => checkDomains([d]), /exact public host name/, d);
    assert.throws(() => checkDomains(["a.co", "b.co", "c.co", "d.co", "e.co", "f.co"]), /at most 5/);
  });
  test("the question names the sites, the folder and the risk; without a desktop the answer is never yes", () => {
    const p = { domains: ["registry.npmjs.org"], kind: "task", workDir: "/proj" };
    assert.match(approvalText(p), /registry\.npmjs\.org[\s\S]*\/proj[\s\S]*could send[\s\S]*npm packages[\s\S]*this job only/);
    process.env.QWEN_PLUGIN_NO_GUI = "1";
    try {
      assert.equal(askForDomains(p), "unavailable");
    } finally { delete process.env.QWEN_PLUGIN_NO_GUI; }
  });
  test("approved domains reach the sandbox of that job only; npm install only for the npm registry", () => {
    const config = defaultConfig();
    const o = { config, workDir: tmp(), stateDir: "/s", npmCache: "/cache" };
    const p = buildProfile("write", { ...o, domains: ["registry.npmjs.org"] });
    assert.deepEqual(p.settings.sandbox.network.allowedDomains, ["registry.npmjs.org"]);
    assert.ok(p.allowedTools.includes("Bash(npm install --ignore-scripts *)"));
    assert.ok(!p.disallowedTools.includes("Bash(npm install *)"));
    assert.ok(p.disallowedTools.includes("Bash(curl *)"));
    assert.equal(p.env.npm_config_ignore_scripts, "true");
    for (const domains of [[], ["example.com"]]) {
      const q = buildProfile("write", { ...o, domains });
      assert.deepEqual(q.settings.sandbox.network.allowedDomains, domains);
      assert.ok(q.disallowedTools.includes("Bash(npm install *)"));
      assert.equal(q.env, undefined);
    }
    assert.deepEqual(config, defaultConfig(), "the configuration is not changed");
    config.runtime.sandbox = false;
    assert.throws(() => buildProfile("write", { ...o, domains: ["example.com"] }), /needs the sandbox/);
  });
  test("the agent is told exactly what is open", () => {
    assert.match(systemGuard({ mode: "write", workDir: "/w", domains: ["a.example.com"] }), /blocked except for a\.example\.com/);
    assert.match(systemGuard({ mode: "write", workDir: "/w" }), /The network is blocked\./);
  });
});

test("git-ignored secret files are write-protected, also from a subfolder, unless the scope names them", () => {
  const r = tmp();
  spawnSync("git", ["init", "-q"], { cwd: r });
  fs.mkdirSync(path.join(r, "app"));
  fs.writeFileSync(path.join(r, ".gitignore"), ".env*\n*.pem\ndist\n");
  for (const f of [".env", "app/.env.local", "app/.env.example", "app/x.pem", "app/dist"]) fs.writeFileSync(path.join(r, f), "x");
  assert.deepEqual(protectedSecrets(r, []).sort(), [".env", "app/.env.local", "app/x.pem"]);
  assert.deepEqual(protectedSecrets(path.join(r, "app"), []).sort(), [".env.local", "x.pem"]);
  assert.deepEqual(protectedSecrets(r, ["app/.env.local", "./.env"]), ["app/x.pem"]);
  assert.ok(deniedWrites(r, []).includes(path.join(r, ".env")));
  assert.ok(buildProfile("write", { config: defaultConfig(), workDir: r, stateDir: "/s" }).disallowedTools.includes("Edit(app/.env.local)"));
});

test("CSS backgrounds: files, style attributes, style blocks and lazy loading", () => {
  const css = readCss(`@import "more.css"; /* url(no.png) */ @font-face{src:url(f.woff2)} body{background:url('../bg.jpg')} @media (min-width:1px){.hero , .x{color:red;background-image:url(hero.webp)}} a{b:url(data:image/png;base64,AA)}`, "https://ex.com/css/a.css");
  assert.deepEqual(css.images, [{ url: "https://ex.com/bg.jpg", selector: "body" }, { url: "https://ex.com/css/hero.webp", selector: ".hero , .x" }]);
  assert.deepEqual(css.imports, ["https://ex.com/css/more.css"]);
  const p = readHtml(`<head><link rel="stylesheet" href="/a.css"><style>.s{background:url(/s.png)}</style></head><div id="top" style="background-image:url(&quot;/in.jpg&quot;)"></div><div class="b c" data-bg="/lazy.jpg"></div>`, "https://ex.com/");
  assert.deepEqual(p.images.map((i) => [i.url, i.alt]), [["https://ex.com/in.jpg", "CSS background of div#top"], ["https://ex.com/lazy.jpg", "CSS background of div.b"], ["https://ex.com/s.png", "CSS background of .s"]]);
  assert.deepEqual(p.stylesheets, ["https://ex.com/a.css"]);
});
