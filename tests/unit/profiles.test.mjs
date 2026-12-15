import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { src } from "../helpers.mjs";

const { buildProfile, validateScope } = await src("permissions/profiles.mjs");
const { defaultConfig, DEFAULT_DENIED_BASH, DEFAULT_ALLOWED_BASH } = await src("config/config.mjs");

const opts = (extra = {}) => ({ config: defaultConfig(), workDir: "/work/dir", stateDir: "/state/dir", ...extra });
const MUTATING = ["Bash", "Edit", "Write", "NotebookEdit"];

describe("read-only profile", () => {
  test("exposes only Read/Glob/Grep and disallows every mutating tool", () => {
    const p = buildProfile("read-only", opts());
    assert.deepEqual(p.tools, ["Read", "Glob", "Grep"]);
    for (const t of MUTATING) {
      assert.ok(!p.tools.includes(t), `tools must not include ${t}`);
      assert.ok(!p.allowedTools.some((a) => a === t || a.startsWith(`${t}(`)), `allowedTools must not include ${t}`);
      assert.ok(p.disallowedTools.includes(t), `disallowedTools must include ${t}`);
    }
    for (const t of ["WebFetch", "WebSearch", "Agent", "Task"]) assert.ok(p.disallowedTools.includes(t));
  });

  test("sandbox: no writable paths, state dir unreadable, network allow-list", () => {
    const cfg = defaultConfig();
    cfg.security.allowedNetworkDomains = ["registry.example.com"];
    const p = buildProfile("read-only", opts({ config: cfg }));
    assert.deepEqual(p.settings, {
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        allowUnsandboxedCommands: false,
        autoAllowBashIfSandboxed: false,
        filesystem: { allowWrite: [], denyRead: ["/state/dir"] },
        network: { allowedDomains: ["registry.example.com"] },
      },
    });
  });

  test("sandbox disabled -> empty settings", () => {
    const cfg = defaultConfig();
    cfg.runtime.sandbox = false;
    assert.deepEqual(buildProfile("read-only", opts({ config: cfg })).settings, {});
  });
});

describe("write profile", () => {
  test("without scope: Edit/Write allowed, Bash only via allow-list rules", () => {
    const p = buildProfile("write", opts());
    assert.deepEqual(p.tools, ["Read", "Glob", "Grep", "Edit", "Write", "Bash"]);
    assert.ok(p.allowedTools.includes("Edit") && p.allowedTools.includes("Write"));
    assert.ok(!p.allowedTools.includes("Bash"), "bare Bash must never be allowed");
    for (const c of DEFAULT_ALLOWED_BASH) assert.ok(p.allowedTools.includes(`Bash(${c})`), c);
  });

  test("scope turns into Edit(glob)/Write(glob) rules only", () => {
    const p = buildProfile("write", opts({ scope: ["src/**", "test/*.js"] }));
    assert.ok(!p.allowedTools.includes("Edit") && !p.allowedTools.includes("Write"));
    for (const r of ["Edit(src/**)", "Write(src/**)", "Edit(test/*.js)", "Write(test/*.js)"]) assert.ok(p.allowedTools.includes(r), r);
    assert.match(p.description, /limited to src\/\*\*, test\/\*\.js/);
  });

  test("protected paths are denied for Edit and Write", () => {
    const p = buildProfile("write", opts({ scope: ["**"] }));
    for (const pp of [".git/**", ".git", ".claude/**", ".mcp.json", ".qwen-plugin.json", ".gitmodules", ".github/workflows/**"]) {
      assert.ok(p.disallowedTools.includes(`Edit(${pp})`), `Edit(${pp})`);
      assert.ok(p.disallowedTools.includes(`Write(${pp})`), `Write(${pp})`);
    }
  });

  test("denied bash list is included verbatim", () => {
    const p = buildProfile("write", opts());
    for (const c of DEFAULT_DENIED_BASH) assert.ok(p.disallowedTools.includes(`Bash(${c})`), c);
    for (const c of ["git push *", "curl *", "claude *", "env", "printenv"]) assert.ok(p.disallowedTools.includes(`Bash(${c})`), c);
    for (const t of ["WebFetch", "WebSearch", "Agent", "Task", "NotebookEdit"]) assert.ok(p.disallowedTools.includes(t));
  });

  test("custom allow/deny lists from config are honoured", () => {
    const cfg = defaultConfig();
    cfg.security.allowedBashCommands = ["make check"];
    cfg.security.deniedBashCommands = ["rm *"];
    const p = buildProfile("write", opts({ config: cfg }));
    assert.ok(p.allowedTools.includes("Bash(make check)"));
    assert.ok(!p.allowedTools.includes("Bash(npm test)"));
    assert.ok(p.disallowedTools.includes("Bash(rm *)"));
  });

  test("sandbox allows writes only to workDir and hides stateDir", () => {
    const p = buildProfile("write", opts());
    assert.deepEqual(p.settings.sandbox.filesystem, { allowWrite: ["/work/dir"], denyRead: ["/state/dir"] });
    assert.equal(p.settings.sandbox.allowUnsandboxedCommands, false);
    assert.equal(p.settings.sandbox.failIfUnavailable, true);
  });

  test("unknown mode throws", () => {
    assert.throws(() => buildProfile("yolo", opts()), /unknown permission mode/);
  });

  test("invalid scope throws before building", () => {
    assert.throws(() => buildProfile("write", opts({ scope: ["../etc"] })), /\.\./);
    assert.throws(() => buildProfile("read-only", opts({ scope: ["/abs"] })), /relative/);
  });
});

describe("validateScope", () => {
  test("accepts relative globs", () => {
    for (const g of ["src/**", "src", "a/b/*.ts", "./src/**", "file.txt", "..foo/x", "**/*.test.mjs"]) assert.equal(validateScope(g), null, g);
  });
  test("rejects absolute, home, traversal, spaces, commas, parens, empty", () => {
    const bad = {
      "/etc/**": /relative/,
      "~/x": /relative/,
      "..": /\.\./,
      "../x": /\.\./,
      "src/../../x": /\.\./,
      "src\\..\\x": /\.\./,
      "a b": /spaces/,
      "a,b": /commas/,
      "Edit(x)": /parentheses/,
      "a\tb": /spaces/,
      "": /empty/,
      "   ": /empty/,
    };
    for (const [g, re] of Object.entries(bad)) assert.match(validateScope(g) ?? "", re, JSON.stringify(g));
    assert.match(validateScope(42), /empty/);
  });
});
