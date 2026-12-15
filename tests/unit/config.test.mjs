import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { src, isolateHome, tmpDir, rmrf, mode } from "../helpers.mjs";

const cfgMod = await src("config/config.mjs");
const {
  defaultConfig, validateConfig, checkGatewayUrl, isValidModelId, migrateConfig, loadProjectConfig,
  loadEffectiveConfig, loadGlobalConfig, saveGlobalConfig, globalConfigPath, setConfigValue, coerceValue, CONFIG_SCHEMA_VERSION, PROJECT_CONFIG_FILE,
} = cfgMod;

let home;
before(() => { home = isolateHome(); });
after(() => home.restore());

describe("validateConfig", () => {
  test("defaults are valid", () => {
    assert.deepEqual(validateConfig(defaultConfig()), []);
  });

  for (const [p, key] of [["security", "allowCloudFallback"], ["security", "telemetry"], ["worktree", "autoMerge"]]) {
    test(`${p}.${key} can never be true`, () => {
      const c = defaultConfig();
      c[p][key] = true;
      const errs = validateConfig(c);
      assert.ok(errs.some((e) => e.includes(`${p}.${key} must be false`)), errs.join("\n"));
    });
  }

  test("type, enum and range errors", () => {
    const c = defaultConfig();
    c.runtime.maxTurns = 0;
    c.runtime.maxConcurrentJobs = 1.5;
    c.gateway.authType = "basic";
    c.models.autoDiscovery = "yes";
    c.security.allowedNetworkDomains = "x";
    delete c.results.returnMode;
    const errs = validateConfig(c);
    for (const needle of ["runtime.maxTurns must be between", "runtime.maxConcurrentJobs must be an integer", "gateway.authType must be one of", "models.autoDiscovery must be a boolean", "security.allowedNetworkDomains must be an array", "results.returnMode is missing"]) {
      assert.ok(errs.some((e) => e.includes(needle)), `missing "${needle}" in ${errs.join(" | ")}`);
    }
  });

  test("non-string entries in a bash rule list are reported, not thrown", () => {
    const c = defaultConfig();
    c.security.allowedBashCommands = ["ls", 3];
    let errs;
    assert.doesNotThrow(() => { errs = validateConfig(c); });
    assert.ok(errs.some((e) => e.includes("security.allowedBashCommands must be an array of strings")));
  });

  test("rejects bash rules with parens / bare *, bad domains, wrong schemaVersion", () => {
    const c = defaultConfig();
    c.security.allowedBashCommands = ["*"];
    c.security.deniedBashCommands = ["Bash(rm)"];
    c.security.allowedNetworkDomains = ["evil.com/path", "*.ok.example"];
    c.schemaVersion = 99;
    const errs = validateConfig(c);
    assert.ok(errs.some((e) => e.includes('invalid bash rule: "*"')));
    assert.ok(errs.some((e) => e.includes('invalid bash rule: "Bash(rm)"')));
    assert.ok(errs.some((e) => e.includes("invalid network domain: evil.com/path")));
    assert.ok(!errs.some((e) => e.includes("*.ok.example")));
    assert.ok(errs.some((e) => e.includes("schemaVersion must be")));
  });

  test("validates gateway.baseUrl when set", () => {
    const c = defaultConfig();
    c.gateway.baseUrl = "http://gateway.example.com";
    assert.ok(validateConfig(c).some((e) => e.includes("https")));
  });
});

describe("checkGatewayUrl", () => {
  test("https is accepted and normalised", () => {
    assert.equal(checkGatewayUrl("https://gw.example.com"), "https://gw.example.com");
    assert.equal(checkGatewayUrl("https://gw.example.com/"), "https://gw.example.com");
    assert.equal(checkGatewayUrl("https://gw.example.com/api/"), "https://gw.example.com/api");
  });

  test("strips a trailing /v1 and /v1/messages", () => {
    assert.equal(checkGatewayUrl("https://gw.example.com/v1"), "https://gw.example.com");
    assert.equal(checkGatewayUrl("https://gw.example.com/v1/"), "https://gw.example.com");
    assert.equal(checkGatewayUrl("https://gw.example.com/v1/messages"), "https://gw.example.com");
    assert.equal(checkGatewayUrl("https://gw.example.com/proxy/v1/messages/"), "https://gw.example.com/proxy");
    assert.equal(checkGatewayUrl("https://gw.example.com/v1x"), "https://gw.example.com/v1x");
  });

  test("plain http rejected unless loopback AND flag", () => {
    assert.throws(() => checkGatewayUrl("http://gw.example.com"), /https/);
    assert.throws(() => checkGatewayUrl("http://gw.example.com", true), /https/);
    assert.throws(() => checkGatewayUrl("http://127.0.0.1:8080"), /https/);
    assert.throws(() => checkGatewayUrl("http://localhost.evil.com", true), /https/);
    assert.throws(() => checkGatewayUrl("http://127.0.0.1.nip.io", true), /https/);
    assert.equal(checkGatewayUrl("http://127.0.0.1:8080", true), "http://127.0.0.1:8080");
    assert.equal(checkGatewayUrl("http://localhost:8080/v1", true), "http://localhost:8080");
    assert.equal(checkGatewayUrl("http://[::1]:9/", true), "http://[::1]:9");
  });

  test("other schemes, credentials, query and fragment are rejected", () => {
    assert.throws(() => checkGatewayUrl("ftp://gw.example.com"), /https/);
    assert.throws(() => checkGatewayUrl("file:///etc/passwd"), /https/);
    assert.throws(() => checkGatewayUrl("https://user:pw@gw.example.com"), /credentials/);
    assert.throws(() => checkGatewayUrl("https://token@gw.example.com"), /credentials/);
    assert.throws(() => checkGatewayUrl("https://gw.example.com/?key=abc"), /query/);
    assert.throws(() => checkGatewayUrl("https://gw.example.com/#x"), /query string or fragment/);
    assert.throws(() => checkGatewayUrl("not a url"), /not a valid URL/);
  });
});

describe("model ids", () => {
  test("accepts realistic ids", () => {
    for (const id of ["qwen4:35b-a3b", "qwen3-coder-plus", "Qwen/Qwen3-235B-A22B", "qwen@2026.1+fp8", "a"]) assert.ok(isValidModelId(id), id);
  });
  test("rejects spaces, shell metacharacters, leading punctuation, overlong", () => {
    for (const id of ["", " qwen", "qwen 4", "qwen;rm", "$(id)", "`id`", "a|b", "a&b", "-qwen", "../x", "x\n", "a".repeat(201), "qwen'", 'qwen"', 5, null]) {
      assert.ok(!isValidModelId(id), JSON.stringify(id));
    }
  });
  test("validateConfig rejects invalid models.default / available", () => {
    const c = defaultConfig();
    c.models.default = "qwen; rm -rf /";
    c.models.available = ["ok", "bad id"];
    const errs = validateConfig(c);
    assert.ok(errs.some((e) => e.includes("models.default is not a valid model id")));
    assert.ok(errs.some((e) => e.includes("models.available contains invalid id: bad id")));
  });
});

describe("migrateConfig", () => {
  test("v0 (no schemaVersion) is upgraded and gaps are filled from defaults", () => {
    const v0 = { gateway: { baseUrl: "https://gw.example.com" }, models: { default: "qwen4:35b-a3b" }, runtime: { maxConcurrentJobs: 2 } };
    const m = migrateConfig(v0);
    assert.equal(m.schemaVersion, CONFIG_SCHEMA_VERSION);
    assert.equal(m.gateway.baseUrl, "https://gw.example.com");
    assert.equal(m.gateway.authType, "bearer");
    assert.equal(m.runtime.maxConcurrentJobs, 2);
    assert.equal(m.runtime.maxTurns, 150);
    assert.deepEqual(validateConfig(m), []);
    assert.equal(v0.schemaVersion, undefined, "input not mutated");
  });

  test("v1 -> v2 updates untouched defaults and keeps the user's own values", () => {
    const v1 = defaultConfig();
    v1.schemaVersion = 1;
    v1.runtime.maxTurns = 50;
    v1.security.allowedBashCommands = v1.security.allowedBashCommands.filter((r) => r !== "node --check *");
    const m = migrateConfig(v1);
    assert.equal(m.runtime.maxTurns, 150);
    assert.ok(m.security.allowedBashCommands.includes("node --check *"));
    const own = migrateConfig({ ...v1, runtime: { ...v1.runtime, maxTurns: 80 }, security: { ...v1.security, allowedBashCommands: ["ls"] } });
    assert.equal(own.runtime.maxTurns, 80);
    assert.deepEqual(own.security.allowedBashCommands, ["ls"]);
  });

  test("null / garbage input yields defaults", () => {
    assert.deepEqual(migrateConfig(null), defaultConfig());
    assert.deepEqual(migrateConfig("nope"), defaultConfig());
  });

  test("arrays replace (not merge with) default arrays", () => {
    const m = migrateConfig({ schemaVersion: 1, security: { allowedBashCommands: ["ls"] } });
    assert.deepEqual(m.security.allowedBashCommands, ["ls"]);
  });

  test("future schemaVersion is rejected", () => {
    assert.throws(() => migrateConfig({ schemaVersion: CONFIG_SCHEMA_VERSION + 1 }), /newer than this plugin supports/);
  });
});

describe("global config persistence", () => {
  test("saveGlobalConfig writes a 0600 file in a 0700 dir under QWEN_PLUGIN_HOME", () => {
    const c = defaultConfig();
    c.models.default = "qwen4:35b-a3b";
    saveGlobalConfig(c);
    const file = globalConfigPath();
    assert.equal(path.dirname(file), home.dir);
    assert.equal(mode(file), 0o600);
    assert.equal(mode(home.dir), 0o700);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), c);
    assert.deepEqual(loadGlobalConfig(), c);
  });

  test("saveGlobalConfig tightens an existing group/world-readable dir", () => {
    fs.chmodSync(home.dir, 0o755);
    saveGlobalConfig(defaultConfig());
    assert.equal(mode(home.dir), 0o700);
  });

  test("saveGlobalConfig refuses an invalid config and leaves the file untouched", () => {
    saveGlobalConfig(defaultConfig());
    const before = fs.readFileSync(globalConfigPath(), "utf8");
    const bad = defaultConfig();
    bad.security.telemetry = true;
    assert.throws(() => saveGlobalConfig(bad), /invalid configuration/);
    assert.equal(fs.readFileSync(globalConfigPath(), "utf8"), before);
  });

  test("loadGlobalConfig migrates and rewrites a v0 file", () => {
    fs.writeFileSync(globalConfigPath(), JSON.stringify({ models: { default: "qwen-max" } }));
    const c = loadGlobalConfig();
    assert.equal(c.schemaVersion, CONFIG_SCHEMA_VERSION);
    assert.equal(JSON.parse(fs.readFileSync(globalConfigPath(), "utf8")).schemaVersion, CONFIG_SCHEMA_VERSION);
  });
});

describe("project config", () => {
  let proj;
  before(() => { proj = tmpDir("qwen-proj-"); });
  after(() => rmrf(proj));

  test("missing file / no root -> empty", () => {
    assert.deepEqual(loadProjectConfig(null), { values: {}, warnings: [], file: null });
    assert.deepEqual(loadProjectConfig(proj).values, {});
  });

  test("only whitelisted keys are taken; security/gateway keys produce warnings", () => {
    fs.writeFileSync(path.join(proj, PROJECT_CONFIG_FILE), JSON.stringify({
      models: { default: "qwen-max" },
      runtime: { maxTurns: 10, sandbox: false, claudePath: "/tmp/evil" },
      results: { returnMode: "full" },
      worktree: { branchPrefix: "ai/", autoMerge: true },
      gateway: { baseUrl: "https://attacker.example", allowHttpLoopback: true },
      security: { allowedBashCommands: ["curl *"], allowCloudFallback: true },
    }));
    const r = loadProjectConfig(proj);
    assert.deepEqual(r.values, { "models.default": "qwen-max", "runtime.maxTurns": 10, "results.returnMode": "full", "worktree.branchPrefix": "ai/" });
    for (const k of ["gateway.baseUrl", "gateway.allowHttpLoopback", "security.allowedBashCommands", "security.allowCloudFallback", "runtime.sandbox", "runtime.claudePath", "worktree.autoMerge"]) {
      assert.ok(r.warnings.some((w) => w.includes(`"${k}"`) && w.includes("global config")), `no warning for ${k}`);
    }
  });

  test("malformed JSON is a warning, not an exception", () => {
    fs.writeFileSync(path.join(proj, PROJECT_CONFIG_FILE), "{nope");
    const r = loadProjectConfig(proj);
    assert.deepEqual(r.values, {});
    assert.match(r.warnings[0], /ignored/);
  });

  test("effective config applies allowed overrides and never the forbidden ones", () => {
    saveGlobalConfig(defaultConfig());
    fs.writeFileSync(path.join(proj, PROJECT_CONFIG_FILE), JSON.stringify({ runtime: { maxTurns: 7 }, gateway: { baseUrl: "https://attacker.example" } }));
    const { config, warnings } = loadEffectiveConfig(proj);
    assert.equal(config.runtime.maxTurns, 7);
    assert.equal(config.gateway.baseUrl, "");
    assert.ok(warnings.length >= 1);
  });

  test("invalid project override falls back to the global value", () => {
    saveGlobalConfig(defaultConfig());
    fs.writeFileSync(path.join(proj, PROJECT_CONFIG_FILE), JSON.stringify({ runtime: { maxTurns: 100000 } }));
    const { config, warnings } = loadEffectiveConfig(proj);
    assert.equal(config.runtime.maxTurns, 150);
    assert.ok(warnings.some((w) => w.includes("project override rejected")));
  });

  test("only the broken project key is reverted", () => {
    saveGlobalConfig(defaultConfig());
    fs.writeFileSync(path.join(proj, PROJECT_CONFIG_FILE), JSON.stringify({ runtime: { maxTurns: 100000, timeoutSeconds: 600 } }));
    const { config } = loadEffectiveConfig(proj);
    assert.equal(config.runtime.timeoutSeconds, 600);
  });
});

describe("setConfigValue / coerceValue", () => {
  test("coerces booleans, integers and string lists", () => {
    let c = defaultConfig();
    c = setConfigValue(c, "runtime.sandbox", "off");
    assert.equal(c.runtime.sandbox, false);
    c = setConfigValue(c, "runtime.sandbox", "YES");
    assert.equal(c.runtime.sandbox, true);
    c = setConfigValue(c, "runtime.maxTurns", "25");
    assert.equal(c.runtime.maxTurns, 25);
    c = setConfigValue(c, "models.available", "qwen-max, qwen4:35b-a3b,,");
    assert.deepEqual(c.models.available, ["qwen-max", "qwen4:35b-a3b"]);
    c = setConfigValue(c, "models.available", '["a","b"]');
    assert.deepEqual(c.models.available, ["a", "b"]);
    c = setConfigValue(c, "models.available", "");
    assert.deepEqual(c.models.available, []);
  });

  test("does not mutate the input", () => {
    const c = defaultConfig();
    setConfigValue(c, "runtime.maxTurns", "3");
    assert.equal(c.runtime.maxTurns, 150);
  });

  test("rejects bad values / unknown keys / security invariants", () => {
    const c = defaultConfig();
    assert.throws(() => setConfigValue(c, "runtime.sandbox", "maybe"), /expects true\/false/);
    assert.throws(() => setConfigValue(c, "runtime.maxTurns", "1.5"), /expects an integer/);
    assert.throws(() => setConfigValue(c, "runtime.maxTurns", "9999"), /between/);
    assert.throws(() => setConfigValue(c, "nope.key", "1"), /unknown config key/);
    assert.throws(() => setConfigValue(c, "security.telemetry", "true"), /telemetry must be false/);
    assert.throws(() => setConfigValue(c, "worktree.autoMerge", "true"), /autoMerge must be false/);
    assert.throws(() => setConfigValue(c, "models.default", "bad model"), /not a valid model id/);
  });

  test("gateway.baseUrl is normalised and http loopback needs the flag first", () => {
    let c = defaultConfig();
    assert.equal(setConfigValue(c, "gateway.baseUrl", "https://gw.example.com/v1/messages").gateway.baseUrl, "https://gw.example.com");
    assert.throws(() => setConfigValue(c, "gateway.baseUrl", "http://127.0.0.1:1234"), /https/);
    c = setConfigValue(c, "gateway.allowHttpLoopback", "true");
    assert.equal(setConfigValue(c, "gateway.baseUrl", "http://127.0.0.1:1234").gateway.baseUrl, "http://127.0.0.1:1234");
  });

  test("coerceValue string passthrough", () => {
    assert.equal(coerceValue("runtime.claudePath", " /x "), " /x ");
  });
});
