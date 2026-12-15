import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { src } from "../helpers.mjs";

const cc = await src("runtime/providers/claude-code.mjs");
const { buildInvocation, isTestCommand, parseTestCounts, compareVersions, describeFailure, MIN_CLAUDE_VERSION } = cc;
const { buildProfile } = await src("permissions/profiles.mjs");
const { defaultConfig } = await src("config/config.mjs");

const PASSTHROUGH = ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM",
  "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"];
const SET_BY_PLUGIN = ["CLAUDE_CODE_MAX_RETRIES", "API_TIMEOUT_MS", "CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL",
  "CLAUDE_CODE_SUBAGENT_MODEL_FORCE", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING",
  "DISABLE_AUTOUPDATER", "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB", "QWEN_PLUGIN_DEPTH", "QWEN_PLUGIN_JOB_ID", "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
  "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"];

const POISON = {
  CLAUDECODE: "1",
  CLAUDE_CODE_SESSION_ID: "parent-session",
  CLAUDE_CODE_ENTRYPOINT: "cli",
  ANTHROPIC_API_KEY: "parent-anthropic-key-SHOULD-NOT-LEAK",
  ANTHROPIC_AUTH_TOKEN: "parent-auth-token",
  ANTHROPIC_BASE_URL: "https://api.anthropic.com",
  CLAUDE_CODE_OAUTH_TOKEN: "oauth-SHOULD-NOT-LEAK",
  CLAUDE_CODE_USE_BEDROCK: "1",
  AWS_SECRET_ACCESS_KEY: "aws",
  NODE_OPTIONS: "--require /tmp/evil.js",
  QWEN_GATEWAY_API_KEY: "should-not-be-inherited",
  FOO: "bar",
};
const saved = {};
before(() => {
  for (const [k, v] of Object.entries(POISON)) { saved[k] = process.env[k]; process.env[k] = v; }
  process.env.HTTPS_PROXY = "http://proxy.corp:3128";
});
after(() => {
  for (const k of Object.keys(POISON)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  delete process.env.HTTPS_PROXY;
});

const API_KEY = "gw-key-0123456789";
const PROMPT = "PROMPT-TEXT-must-go-on-stdin";
function spec(over = {}) {
  const config = over.config ?? defaultConfig();
  const profile = buildProfile(over.mode ?? "read-only", { config, workDir: "/w", stateDir: "/s", scope: over.scope });
  return {
    config, profile, model: "qwen4:35b-a3b", maxTurns: 17, apiKey: API_KEY, jobId: "job-abc123-0f0f",
    configDir: "/s/runtime/claude-config", baseUrl: "https://gw.example.com", prompt: PROMPT,
    sessionId: "11111111-1111-1111-1111-111111111111", appendSystemPrompt: "GUARD", ...over,
  };
}
const flagValue = (args, flag) => args[args.indexOf(flag) + 1];

describe("buildInvocation env", () => {
  test("contains only allow-listed parent vars plus the ones it sets", () => {
    const { env } = buildInvocation(spec());
    const allowed = new Set([...PASSTHROUGH, ...SET_BY_PLUGIN]);
    for (const k of Object.keys(env)) assert.ok(allowed.has(k), `unexpected env var ${k}`);
    for (const k of ["CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "AWS_SECRET_ACCESS_KEY", "NODE_OPTIONS", "QWEN_GATEWAY_API_KEY", "FOO"]) {
      assert.ok(!(k in env), `${k} must not be inherited`);
    }
    assert.equal(env.HOME, process.env.HOME);
    assert.equal(env.PATH, process.env.PATH);
    assert.equal(env.HTTPS_PROXY, "http://proxy.corp:3128");
    assert.ok(!Object.values(env).some((v) => String(v).includes("SHOULD-NOT-LEAK")));
  });

  test("bearer mode: ANTHROPIC_AUTH_TOKEN only, no ANTHROPIC_API_KEY", () => {
    const { env } = buildInvocation(spec());
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, API_KEY);
    assert.ok(!("ANTHROPIC_API_KEY" in env));
  });

  test("x-api-key mode: ANTHROPIC_API_KEY only, no ANTHROPIC_AUTH_TOKEN", () => {
    const config = defaultConfig();
    config.gateway.authType = "x-api-key";
    const { env } = buildInvocation(spec({ config }));
    assert.equal(env.ANTHROPIC_API_KEY, API_KEY);
    assert.ok(!("ANTHROPIC_AUTH_TOKEN" in env));
  });

  test("routing, isolation and safety vars", () => {
    const { env } = buildInvocation(spec());
    assert.equal(env.ANTHROPIC_BASE_URL, "https://gw.example.com");
    assert.equal(env.CLAUDE_CONFIG_DIR, "/s/runtime/claude-config");
    for (const k of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"]) assert.equal(env[k], "qwen4:35b-a3b", k);
    assert.equal(env.QWEN_PLUGIN_DEPTH, "1");
    assert.equal(env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
    assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
    assert.equal(env.DISABLE_TELEMETRY, "1");
    assert.equal(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS, "1");
    assert.equal(env.QWEN_PLUGIN_JOB_ID, "job-abc123-0f0f");
  });

  test("experimental betas var omitted when disabled in config", () => {
    const config = defaultConfig();
    config.gateway.disableExperimentalBetas = false;
    assert.ok(!("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS" in buildInvocation(spec({ config })).env));
  });
});

describe("buildInvocation args", () => {
  test("hardening flags are present", () => {
    const { args } = buildInvocation(spec());
    assert.equal(args[0], "-p");
    for (const f of ["--restricted", "--strict-mcp-config", "--disable-slash-commands"]) assert.ok(args.includes(f), f);
    assert.equal(flagValue(args, "--setting-sources"), "");
    assert.equal(flagValue(args, "--permission-prompts"), "none");
    if (args.includes("--permission-mode")) assert.ok(!["bypassPermissions", "acceptEdits"].includes(flagValue(args, "--permission-mode")));
    assert.equal(flagValue(args, "--max-turns"), "17");
    assert.equal(flagValue(args, "--model"), "qwen4:35b-a3b");
    assert.equal(flagValue(args, "--output-format"), "stream-json");
    assert.equal(flagValue(args, "--tools"), "Read,Glob,Grep");
  });

  test("never bypasses permissions", () => {
    for (const mode of ["read-only", "write"]) {
      const { args } = buildInvocation(spec({ mode }));
      assert.ok(!args.includes("--dangerously-skip-permissions"));
      assert.ok(!args.some((a) => /bypassPermissions/.test(a)));
      assert.ok(!args.includes("--allow-dangerously-skip-permissions"));
    }
  });

  test("prompt and API key never appear in argv", () => {
    for (const mode of ["read-only", "write"]) {
      const { args } = buildInvocation(spec({ mode }));
      assert.ok(!args.some((a) => a.includes(PROMPT)), "prompt in argv");
      assert.ok(!args.some((a) => a.includes(API_KEY)), "api key in argv");
    }
  });

  test("sandbox settings passed as JSON via --settings; omitted when sandbox off", () => {
    const { args } = buildInvocation(spec({ mode: "write" }));
    const settings = JSON.parse(flagValue(args, "--settings"));
    assert.equal(settings.sandbox.enabled, true);
    const config = defaultConfig();
    config.runtime.sandbox = false;
    assert.ok(!buildInvocation(spec({ config })).args.includes("--settings"));
  });

  test("allowed/disallowed tools follow the profile", () => {
    const { args } = buildInvocation(spec({ mode: "write", scope: ["src/**"] }));
    assert.ok(args.includes("Edit(src/**)"));
    assert.ok(args.includes("Bash(git push *)"));
    const ai = args.indexOf("--allowedTools");
    const di = args.indexOf("--disallowedTools");
    assert.ok(ai < di);
    assert.ok(args.indexOf("Bash(git push *)") > di);
    assert.ok(args.indexOf("Edit(src/**)") > ai && args.indexOf("Edit(src/**)") < di);
  });

  test("--session-id for new sessions, --resume when resuming (never both)", () => {
    const a = buildInvocation(spec()).args;
    assert.equal(flagValue(a, "--session-id"), "11111111-1111-1111-1111-111111111111");
    assert.ok(!a.includes("--resume"));
    const b = buildInvocation(spec({ resumeSessionId: "22222222-2222-2222-2222-222222222222" })).args;
    assert.equal(flagValue(b, "--resume"), "22222222-2222-2222-2222-222222222222");
    assert.ok(!b.includes("--session-id"));
    const c = buildInvocation(spec({ sessionId: undefined })).args;
    assert.ok(!c.includes("--session-id") && !c.includes("--resume"));
  });

  test("--autocompact always has a safe value; --append-system-prompt passes the guard", () => {
    const config = defaultConfig();
    assert.equal(flagValue(buildInvocation(spec({ config })).args, "--autocompact"), "160000");
    config.runtime.autocompactTokens = 150000;
    assert.equal(flagValue(buildInvocation(spec({ config })).args, "--autocompact"), "150000");
    assert.equal(flagValue(buildInvocation(spec()).args, "--append-system-prompt"), "GUARD");
  });
});

describe("isTestCommand", () => {
  test("recognises common test runners", () => {
    for (const c of ["npm test", "npm run test", "npm run test:unit", "pnpm test", "yarn test", "npx jest --ci", "npx vitest run", "pytest -q", "python3 -m pytest tests", "python -m pytest", "go test ./...", "cargo test", "make test", "node --test", "node --test tests/", "cd sub && npm test", "FOO=1; pytest", "(cargo test)"]) {
      assert.equal(isTestCommand(c), true, c);
    }
  });
  test("rejects non-test commands", () => {
    for (const c of ["", null, undefined, "ls", "git status", "npm install", "node index.js", "echo hi", "mytest", "npm run build"]) {
      assert.equal(isTestCommand(c), false, String(c));
    }
  });
  test("file names that merely contain a runner name are not tests", () => {
    for (const c of ["cat jest.config.js", "ls pytest.ini", "cat vitest.config.ts"]) assert.equal(isTestCommand(c), false, c);
  });
});

describe("parseTestCounts", () => {
  test("node --test TAP summary", () => {
    assert.deepEqual(parseTestCounts("TAP version 13\nok 1 - x\n1..3\n# tests 3\n# pass 2\n# fail 1\n"), { passed: 2, failed: 1 });
  });
  test("node --test default (spec) reporter summary", () => {
    assert.deepEqual(parseTestCounts("✔ x (0.2ms)\nℹ tests 3\nℹ suites 0\nℹ pass 2\nℹ fail 1\n"), { passed: 2, failed: 1 });
  });
  test("jest", () => {
    assert.deepEqual(parseTestCounts("Test Suites: 1 failed, 2 passed, 3 total\nTests:       1 failed, 5 passed, 6 total"), { passed: 5, failed: 1 });
    assert.equal(parseTestCounts("Tests:       5 passed, 5 total").passed, 5);
  });
  test("pytest", () => {
    assert.deepEqual(parseTestCounts("===== 3 passed, 1 failed in 0.12s ====="), { passed: 3, failed: 1 });
    assert.deepEqual(parseTestCounts("===== 7 passed in 0.12s ====="), { passed: 7, failed: null });
  });
  test("cargo", () => {
    assert.deepEqual(parseTestCounts("running 10 tests\ntest result: ok. 10 passed; 0 failed; 0 ignored"), { passed: 10, failed: 0 });
    assert.deepEqual(parseTestCounts("test result: FAILED. 8 passed; 2 failed; 0 ignored"), { passed: 8, failed: 2 });
  });
  test("unknown output -> nulls", () => {
    assert.deepEqual(parseTestCounts("all good"), { passed: null, failed: null });
    assert.deepEqual(parseTestCounts(undefined), { passed: null, failed: null });
  });
});

describe("compareVersions", () => {
  test("orders semver-ish strings numerically", () => {
    assert.ok(compareVersions("2.1.300", "2.1.259") > 0);
    assert.ok(compareVersions("2.1.9", "2.1.10") < 0);
    assert.ok(compareVersions("10.0.0", "9.9.9") > 0);
    assert.equal(compareVersions("2.1", "2.1.0"), 0);
    assert.equal(compareVersions("2.1.259", MIN_CLAUDE_VERSION), 0);
    assert.ok(compareVersions("2.1.258", MIN_CLAUDE_VERSION) < 0);
  });
});

describe("describeFailure", () => {
  const base = { spawnError: null, isolationError: null, terminated: null, subtype: null, apiErrorStatus: null, isError: false, resultSeen: true, finalText: "done", exitCode: 0, signal: null, stderrTail: "" };
  test("success -> null", () => assert.equal(describeFailure(base), null));
  test("401/403 -> setup hint, no /login", () => {
    for (const s of [401, 403]) {
      const m = describeFailure({ ...base, isError: true, apiErrorStatus: s, finalText: "Invalid API key · Please run /login" });
      assert.match(m, new RegExp(`HTTP ${s}`));
      assert.match(m, /\/qwen:setup/);
      assert.doesNotMatch(m, /\/login/);
    }
  });
  test("other HTTP status includes text", () => {
    assert.match(describeFailure({ ...base, isError: true, apiErrorStatus: 500, finalText: "upstream boom" }), /HTTP 500: upstream boom/);
  });
  test("timeout / cancelled / max turns", () => {
    assert.equal(describeFailure({ ...base, terminated: "timeout" }), "timed out");
    assert.equal(describeFailure({ ...base, terminated: "cancelled" }), "cancelled");
    assert.match(describeFailure({ ...base, terminated: "max_turns" }), /maximum number of turns/);
    assert.match(describeFailure({ ...base, isError: true, subtype: "error_max_turns" }), /maximum number of turns/);
  });
  test("spawn and isolation errors take precedence", () => {
    assert.match(describeFailure({ ...base, spawnError: "ENOENT", terminated: "timeout" }), /could not start.*ENOENT/);
    assert.match(describeFailure({ ...base, isolationError: "runtime reported model x" }), /isolation check failed/);
  });
  test("no result event", () => {
    const m = describeFailure({ ...base, resultSeen: false, exitCode: 1, signal: "SIGKILL", stderrTail: "fatal thing" });
    assert.match(m, /without a result/);
    assert.match(m, /code 1, signal SIGKILL/);
    assert.match(m, /fatal thing/);
  });
  test("generic runtime error text is redacted", () => {
    const m = describeFailure({ ...base, isError: true, finalText: "failed with Authorization: Bearer abcdef" });
    assert.doesNotMatch(m, /abcdef/);
  });
});
