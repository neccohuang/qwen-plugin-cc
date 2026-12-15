import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { src } from "../helpers.mjs";

const { redact, registerSecret, clearSecrets } = await src("security/redact.mjs");

afterEach(() => clearSecrets());

describe("redact", () => {
  test("null/undefined pass through", () => {
    assert.equal(redact(null), null);
    assert.equal(redact(undefined), undefined);
  });

  test("registered secrets are masked everywhere", () => {
    registerSecret("my-gateway-key-1234");
    assert.equal(redact("key=my-gateway-key-1234 and again my-gateway-key-1234"), "key=[REDACTED] and again [REDACTED]");
  });

  test("short secrets (<4 chars) and non-strings are not registered", () => {
    registerSecret("abc");
    registerSecret(12345);
    assert.equal(redact("abc 12345"), "abc 12345");
  });

  test("clearSecrets forgets registered secrets", () => {
    registerSecret("forget-me-please");
    clearSecrets();
    assert.equal(redact("forget-me-please"), "forget-me-please");
  });

  test("authorization header (bearer)", () => {
    assert.equal(redact("Authorization: Bearer abc.def-123"), "Authorization: Bearer [REDACTED]");
    assert.equal(redact("authorization=bearer tok"), "authorization=bearer [REDACTED]");
    assert.equal(redact(`curl -H "Authorization: Bearer xyz789" url`), `curl -H "Authorization: Bearer [REDACTED]" url`);
  });

  test("x-api-key header", () => {
    assert.equal(redact("x-api-key: k-12345"), "x-api-key: [REDACTED]");
    assert.equal(redact("X-Api-Key=k"), "X-Api-Key=[REDACTED]");
  });

  test("env assignments", () => {
    assert.equal(redact("ANTHROPIC_AUTH_TOKEN=tok123 ls"), "ANTHROPIC_AUTH_TOKEN=[REDACTED] ls");
    assert.equal(redact("ANTHROPIC_API_KEY = abc"), "ANTHROPIC_API_KEY = [REDACTED]");
    assert.equal(redact("export QWEN_GATEWAY_API_KEY=zzz"), "export QWEN_GATEWAY_API_KEY=[REDACTED]");
  });

  test("sk- style keys", () => {
    assert.equal(redact("key sk-abcdefghijklmnop1234 end"), "key [REDACTED] end");
    assert.equal(redact("sk-short"), "sk-short");
  });

  test("credentials embedded in URLs", () => {
    assert.equal(redact("cannot reach https://user:pa55@gw.example.com/v1"), "cannot reach https://[REDACTED]@gw.example.com/v1");
    assert.equal(redact("http://a:b@127.0.0.1:80"), "http://[REDACTED]@127.0.0.1:80");
  });

  test("objects are deep-redacted and structure preserved", () => {
    registerSecret("supersecretvalue");
    const out = redact({ a: "supersecretvalue", nested: { list: ["x supersecretvalue y", 3, true, null] }, url: "https://u:p@h/" });
    assert.deepEqual(out, { a: "[REDACTED]", nested: { list: ["x [REDACTED] y", 3, true, null] }, url: "https://[REDACTED]@h/" });
  });

  test("header/env objects with unregistered tokens are redacted", () => {
    const out = redact({ headers: { authorization: "Bearer abcdef123456", "x-api-key": "kkk12345" }, env: { ANTHROPIC_AUTH_TOKEN: "tok123456" } });
    const s = JSON.stringify(out);
    assert.ok(!s.includes("abcdef123456"), s);
    assert.ok(!s.includes("kkk12345"), s);
    assert.ok(!s.includes("tok123456"), s);
  });

  test("non-bearer authorization schemes are fully redacted", () => {
    assert.ok(!redact("Authorization: Basic dXNlcjpwYXNz").includes("dXNlcjpwYXNz"));
  });
});
