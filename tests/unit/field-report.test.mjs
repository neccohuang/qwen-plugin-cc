// Regression tests for problems reported from real use (2026-12-15).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { src, tmpDir, writeFiles, isolateHome } from "../helpers.mjs";

const cc = await src("runtime/providers/claude-code.mjs");
const { buildProfile } = await src("permissions/profiles.mjs");
const { snapshotDir, changedFiles } = await src("utils/dir-snapshot.mjs");
const { systemGuard } = await src("prompts/builder.mjs");
const { effortFor } = await src("jobs/launcher.mjs");
const { defaultConfig, isServerCommand, saveGlobalConfig, loadEffectiveConfig } = await src("config/config.mjs");
const { buildResult } = await src("results/result.mjs");

test("blank final text is a failure that explains the hidden reasoning", () => {
  const o = { resultSeen: true, isError: false, finalText: " \n", stderrTail: "", exitCode: 0, signal: null, responses: [{ thinking_chars: 59491, stop_reason: "end_turn", output_tokens: 17666 }] };
  assert.match(cc.describeFailure(o), /without any visible answer.*59491 characters of hidden reasoning.*end_turn/);
});

describe("response tracker", () => {
  test("keeps sizes and stop reason, never the reasoning text; progress is throttled", () => {
    const events = [];
    let t = 0;
    const tr = cc.createResponseTracker((e) => events.push(e), () => t);
    tr.handle({ type: "message_start" });
    for (let i = 0; i < 50; i++) { t += 1000; tr.handle({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "SECRET" } }); }
    tr.handle({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } });
    tr.handle({ type: "message_stop" });
    assert.equal(events.filter((e) => e.type === "progress").length, 5);
    assert.deepEqual(events.at(-1), { type: "model_response", thinking_chars: 300, text_chars: 0, tool_input_chars: 0, stop_reason: "end_turn", context_tokens: 0, output_tokens: 7, seconds: 50 });
    assert.ok(!JSON.stringify([events, tr.responses]).includes("SECRET"));
  });
  test("a response that never finished is recorded as cut off", () => {
    const tr = cc.createResponseTracker(() => {});
    tr.handle({ type: "message_start" });
    tr.handle({ type: "message_start" });
    tr.handle({ type: "message_delta", delta: { stop_reason: "end_turn" } });
    tr.handle({ type: "message_stop" });
    assert.deepEqual(tr.responses.map((r) => r.stop_reason), [null, "end_turn"]);
    const job = { job_id: "j", kind: "task", status: "completed", permission_mode: "write" };
    const r = buildResult({ job, outcome: { finalText: "x", responses: tr.responses }, failure: null, filesChanged: [], diffStat: [], gitInfo: null });
    assert.ok(r.warnings.some((w) => /cut off 1 model response/.test(w)));
  });
  test("events outside a message are ignored", () => {
    const tr = cc.createResponseTracker(() => assert.fail("no event expected"));
    tr.handle({ type: "content_block_delta", delta: { type: "text_delta", text: "x" } });
    tr.handle(undefined);
  });
});

test("directory snapshot: create, modify, delete; skips node_modules; reports an incomplete walk", () => {
  const d = tmpDir();
  writeFiles(d, { "a.txt": "1", "b/c.txt": "1", "gone.txt": "1", "node_modules/x.js": "1" });
  const before = snapshotDir(d);
  writeFiles(d, { "b/c.txt": "2", "new.txt": "1", "node_modules/y.js": "1" });
  fs.rmSync(path.join(d, "gone.txt"));
  assert.deepEqual(changedFiles(before.files, snapshotDir(d).files), ["b/c.txt", "gone.txt", "new.txt"]);
  assert.deepEqual(before.skipped, ["node_modules"]);
  assert.equal(snapshotDir(d, { maxFiles: 1 }).complete, false);
});

test("write jobs are told which commands exist", () => {
  const g = systemGuard({ mode: "write", workDir: "/w", allowedCommands: ["npm test", "npm test *", "node --check *"] });
  assert.match(g, /Only these shell commands are permitted.*npm test \*; node --check \*\./);
  assert.doesNotMatch(systemGuard({ mode: "read-only", workDir: "/w" }), /shell commands are permitted/);
});

describe("runtime.allowLocalServer", () => {
  const build = (/** @type {any} */ mode, on, scope = []) => {
    const config = defaultConfig();
    config.runtime.allowLocalServer = on;
    return buildProfile(mode, { config, scope, workDir: "/w", stateDir: "/s" });
  };
  test("is off by default: no binding, no server commands", () => {
    assert.equal(defaultConfig().runtime.allowLocalServer, false);
    const p = build("write", false);
    assert.equal(p.settings.sandbox.network.allowLocalBinding, undefined);
    assert.ok(!p.allowedTools.includes("Bash(npm start)"));
  });
  test("on: only write jobs get it and the internet stays blocked", () => {
    const p = build("write", true);
    assert.deepEqual(p.settings.sandbox.network, { allowedDomains: [], allowLocalBinding: true });
    assert.ok(p.allowedTools.includes("Bash(npm start)"));
    const ro = build("read-only", true);
    assert.equal(ro.settings.sandbox.network.allowLocalBinding, undefined);
    assert.ok(!ro.tools.includes("Bash"));
  });
  test("server commands are recognised exactly", () => {
    for (const c of ["npm start", "npm run dev -- --port 3", "python3 -m http.server 8000"]) assert.equal(isServerCommand(c), true, c);
    for (const c of ["npm test", "npm startle", "node --test"]) assert.equal(isServerCommand(c), false, c);
  });
  test("a repository cannot turn it on", () => {
    const { restore } = isolateHome();
    try {
      saveGlobalConfig(defaultConfig());
      const dir = tmpDir();
      writeFiles(dir, { ".qwen-plugin.json": JSON.stringify({ runtime: { allowLocalServer: true } }) });
      const r = loadEffectiveConfig(dir);
      assert.equal(r.config.runtime.allowLocalServer, false);
      assert.equal(r.warnings.length, 1);
    } finally {
      restore();
    }
  });
});

test("auto effort: deep for reviews, low for writing, explicit value wins", () => {
  assert.deepEqual([effortFor("review", "auto"), effortFor("implement", "auto"), effortFor("implement", "max")], ["high", "low", "max"]);
});

test("edits after the last test run are flagged", () => {
  const job = { job_id: "j", kind: "task", status: "completed", permission_mode: "write" };
  const testRuns = [{ command: "npm test", denied: false, exit_code: 0, passed: 1, failed: 0 }];
  const w = (/** @type {boolean} */ e) => buildResult({ job, outcome: { finalText: "x", testRuns, editedAfterLastTest: e }, failure: null, filesChanged: ["a"], diffStat: [], gitInfo: null }).warnings;
  assert.ok(w(true).some((x) => /edited after the last test/.test(x)));
  assert.deepEqual(w(false), []);
});

test("a test cut off by stopping the job is not a failed test", () => {
  const job = { job_id: "j", kind: "task", status: "failed", permission_mode: "write" };
  const run = (o) => ({ command: "npm test", denied: false, passed: null, failed: null, ...o });
  const r = buildResult({ job, outcome: { finalText: "x", testRuns: [run({ exit_code: 0, passed: 3, failed: 0 }), run({ exit_code: null, interrupted: true })] }, failure: "timed out", filesChanged: [], diffStat: [], gitInfo: null });
  assert.equal(r.tests.last_run_succeeded, null);
  assert.equal(r.tests.runs[1].interrupted, true);
  assert.ok(r.warnings.some((w) => /cut off/.test(w)));
});

describe("test evidence from the event stream", () => {
  const use = (id, name, input) => ({ type: "assistant", message: { id: `m${id}`, content: [{ type: "tool_use", id, name, input }] } });
  const res = (id, content, is_error = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });
  const end = { type: "result", subtype: "success", result: "SUMMARY: ok", num_turns: 3 };
  const pass = [use("a", "Bash", { command: "npm test" }), res("a", "# pass 1\n# fail 0")];
  const play = async (messages) => {
    const dir = tmpDir();
    const bin = path.join(dir, "fake-claude.mjs");
    fs.writeFileSync(bin, `#!${process.execPath}\nprocess.stdin.resume();process.stdout.write(${JSON.stringify(messages.map((m) => JSON.stringify(m)).join("\n"))});process.stdin.on("end",()=>process.exit(0));`, { mode: 0o755 });
    const outcome = await cc.run({ binary: bin, config: defaultConfig(), jobId: "j", model: "m", baseUrl: "http://127.0.0.1:9", apiKey: "test-key", configDir: dir, workDir: dir, profile: { tools: ["Bash"], allowedTools: ["Bash"], disallowedTools: ["Agent"], settings: {} }, prompt: "x", maxTurns: 9, timeoutMs: 20000, sessionId: "s" });
    return buildResult({ job: { job_id: "j", kind: "task", status: "completed", permission_mode: "write" }, outcome, failure: null, filesChanged: ["a"], diffStat: [], gitInfo: null });
  };
  test("baseline: one passing run", async () => {
    const r = await play([...pass, end]);
    assert.deepEqual([r.tests.last_run_succeeded, r.warnings], [true, []]);
  });
  test("a later background test makes the result unknown", async () => {
    const r = await play([...pass, use("b", "Bash", { command: "npm test", run_in_background: true }), res("b", "Command running in background with ID: x"), end]);
    assert.equal(r.tests.runs.length, 2);
    assert.equal(r.tests.last_run_succeeded, null);
    assert.ok(r.warnings.some((w) => /background/.test(w)));
    assert.ok(!process.getActiveResourcesInfo().includes("Timeout"), "no timer may outlive the run");
  });
  test("a test call without any result is unknown", async () => {
    const r = await play([...pass, use("b", "Bash", { command: "npm test" }), end]);
    assert.equal(r.tests.last_run_succeeded, null);
  });
  test("a denied re-test does not hide that files changed after the last test", async () => {
    const r = await play([...pass, use("w", "Write", { file_path: "/a", content: "x" }), res("w", "ok"), use("b", "Bash", { command: "npm test | foo" }), res("b", "Permission for this tool use was denied. It requires approval", true), end]);
    assert.ok(r.warnings.some((w) => /edited after the last test/.test(w)), JSON.stringify(r.warnings));
  });
});
