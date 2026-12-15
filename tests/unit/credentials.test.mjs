// Only side-effect-free paths: never touches the real Keychain / libsecret and
// never triggers promptForKey (GUI dialog).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { src } from "../helpers.mjs";

const cred = await src("credentials/credentials.mjs");
const { defaultConfig } = await src("config/config.mjs");
const { redact, clearSecrets } = await src("security/redact.mjs");

const saved = {};
before(() => {
  for (const k of ["QWEN_GATEWAY_API_KEY", "QWEN_PLUGIN_KEYCHAIN_SERVICE"]) saved[k] = process.env[k];
  process.env.QWEN_PLUGIN_KEYCHAIN_SERVICE = `qwen-plugin-cc-test-${randomBytes(6).toString("hex")}`;
});
after(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  clearSecrets();
});

const cfg = (provider) => {
  const c = defaultConfig();
  c.gateway.credentialProvider = provider;
  return c;
};

describe("validateKeyShape", () => {
  test("accepts printable ASCII keys", () => {
    for (const k of ["abcd", "sk-ABC_123.xyz~!@#$%^&*()", "x".repeat(4096)]) assert.equal(cred.validateKeyShape(k), null);
  });
  test("rejects short/long/whitespace/quotes/backslash/non-ASCII/non-string", () => {
    for (const k of ["abc", "x".repeat(4097), "ab cd", "abcd\n", "ab\"cd", "ab'cd", "ab\\cd", "金鑰金鑰", "abcd\u0000", 1234, null, undefined]) {
      assert.notEqual(cred.validateKeyShape(k), null, JSON.stringify(k));
    }
  });
});

describe("resolveProvider", () => {
  test("explicit providers are returned as-is", () => {
    for (const p of ["keychain", "secret-tool", "env"]) assert.equal(cred.resolveProvider(cfg(p)), p);
  });
  test("auto picks keychain on macOS", { skip: process.platform !== "darwin" }, () => {
    assert.equal(cred.resolveProvider(cfg("auto")), "keychain");
  });
});

describe("env provider", () => {
  test("QWEN_GATEWAY_API_KEY wins and is registered for redaction", () => {
    process.env.QWEN_GATEWAY_API_KEY = "env-provided-key-777";
    const r = cred.getApiKey(cfg("env"));
    assert.equal(r.key, "env-provided-key-777");
    assert.equal(r.provider, "env");
    assert.match(r.source, /QWEN_GATEWAY_API_KEY/);
    assert.equal(redact("x env-provided-key-777 y"), "x [REDACTED] y");
    delete process.env.QWEN_GATEWAY_API_KEY;
  });
  test("env provider without the variable -> error, no key", () => {
    delete process.env.QWEN_GATEWAY_API_KEY;
    const r = cred.getApiKey(cfg("env"));
    assert.equal(r.key, null);
    assert.match(r.error, /not set/);
  });
  test("env provider is read-only; bad shapes rejected before any storage", () => {
    assert.throws(() => cred.setApiKey(cfg("env"), "valid-key-1234"), /read-only/);
    assert.throws(() => cred.setApiKey(cfg("keychain"), "has space"), /printable ASCII/);
    assert.equal(cred.deleteApiKey(cfg("env")), false);
  });
});
