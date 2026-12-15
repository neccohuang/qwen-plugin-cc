import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { src } from "../helpers.mjs";

const { buildResult } = await src("results/result.mjs");

const job = (over = {}) => ({ job_id: "job-abc123-0f0f", kind: "fix", status: "completed", model: "qwen4:35b-a3b", permission_mode: "write", scope: [], ...over });
const outcome = (over = {}) => ({ finalText: "SUMMARY: done\nCHANGES:\n- none\nTESTS:\n- none\nREMAINING:\n- none", testRuns: [], permissionDenials: [], sessionId: "s", numTurns: 3, durationMs: 10, ...over });

describe("buildResult", () => {
  test("basic shape", () => {
    const r = buildResult({ job: job(), outcome: outcome(), filesChanged: ["a.js"], diffStat: [{ path: "a.js", added: 2, removed: 1 }], gitInfo: { branch: "b" } });
    assert.equal(r.summary, "done");
    assert.deepEqual(r.files_changed, [{ path: "a.js", added: 2, removed: 1 }]);
    assert.deepEqual(r.warnings, []);
    assert.equal(r.review_required, true);
    assert.equal(r.tests.executed, false);
    assert.equal(r.tests.passed, null);
    assert.equal(r.tests.last_run_succeeded, null);
    assert.deepEqual(r.git, { branch: "b" });
    assert.deepEqual(r.session, { agent_session_id: "s", num_turns: 3, duration_ms: 10, effort: null });
  });

  test("out-of-scope files are detected", () => {
    const r = buildResult({ job: job({ scope: ["src/**", "README.md"] }), outcome: outcome(), filesChanged: ["src/a.js", "README.md", "package.json", "test/x.js"], diffStat: [] });
    assert.deepEqual(r.out_of_scope_files, ["package.json", "test/x.js"]);
    assert.ok(r.warnings.some((w) => w.includes("outside the allowed scope: package.json, test/x.js")));
  });

  test("no scope -> nothing out of scope", () => {
    const r = buildResult({ job: job(), outcome: outcome(), filesChanged: ["anything.js"], diffStat: [] });
    assert.deepEqual(r.out_of_scope_files, []);
  });

  test("read-only job with working-tree changes warns", () => {
    const r = buildResult({ job: job({ permission_mode: "read-only" }), outcome: outcome(), filesChanged: ["x", "y"], diffStat: [] });
    assert.ok(r.warnings.some((w) => w.includes("working tree changed during a read-only job (2 file(s))")));
  });

  test("report mentions tests but none executed -> warning", () => {
    const o = outcome({ finalText: "SUMMARY: ok\nTESTS:\n- npm test: passed\n" });
    const r = buildResult({ job: job(), outcome: o, filesChanged: [], diffStat: [] });
    assert.ok(r.warnings.some((w) => w.includes("report mentions tests, but no test command was actually executed")));
    assert.deepEqual(r.agent_report.tests, ["npm test: passed"]);
  });

  test("denied test runs do not count as executed", () => {
    const o = outcome({ finalText: "TESTS:\n- npm test: passed", testRuns: [{ command: "npm test", denied: true, exit_code: null, passed: null, failed: null }] });
    const r = buildResult({ job: job(), outcome: o, filesChanged: [], diffStat: [] });
    assert.equal(r.tests.executed, false);
    assert.ok(r.warnings.some((w) => w.includes("no test command was actually executed")));
  });

  test("counts come from the last executed run, not the sum of every attempt", () => {
    const o = outcome({
      testRuns: [
        { command: "npm test", denied: false, exit_code: 0, passed: 5, failed: 0 },
        { command: "pytest", denied: false, exit_code: 1, passed: 3, failed: 2 },
        { command: "go test", denied: false, exit_code: 0, passed: null, failed: null },
        { command: "cargo test", denied: true, exit_code: null, passed: 100, failed: 100 },
      ],
    });
    const r = buildResult({ job: job(), outcome: o, filesChanged: [], diffStat: [] });
    assert.equal(r.tests.executed, true);
    assert.equal(r.tests.runs.length, 3);
    assert.equal(r.tests.passed, null);
    assert.equal(r.tests.last_run_succeeded, true);
    const r2 = buildResult({ job: job(), outcome: outcome({ testRuns: o.testRuns.slice(0, 2) }), filesChanged: [], diffStat: [] });
    assert.deepEqual([r2.tests.passed, r2.tests.failed, r2.tests.last_run_succeeded], [3, 2, false]);
  });

  test("all-null counts stay null; all exit 0 -> succeeded", () => {
    const o = outcome({ testRuns: [{ command: "make test", denied: false, exit_code: 0, passed: null, failed: null }] });
    const r = buildResult({ job: job(), outcome: o, filesChanged: [], diffStat: [] });
    assert.equal(r.tests.passed, null);
    assert.equal(r.tests.failed, null);
    assert.equal(r.tests.last_run_succeeded, true);
  });

  test("permission denials produce a warning; extra warnings preserved", () => {
    const o = outcome({ permissionDenials: [{ tool: "Bash", input: { command: "curl x" } }] });
    const r = buildResult({ job: job(), outcome: o, filesChanged: [], diffStat: [], warnings: ["pre"] });
    assert.equal(r.warnings[0], "pre");
    assert.ok(r.warnings.some((w) => w.includes("1 tool call(s) were denied")));
    assert.equal(r.permission_denials.length, 1);
  });

  test("summary falls back to first lines, then to failure", () => {
    const r1 = buildResult({ job: job(), outcome: outcome({ finalText: "line1\nline2\nline3\nline4" }), filesChanged: [], diffStat: [] });
    assert.equal(r1.summary, "line1 line2 line3");
    const r2 = buildResult({ job: job({ status: "failed" }), outcome: null, failure: "timed out", filesChanged: [], diffStat: null });
    assert.equal(r2.summary, "failed: timed out");
    assert.equal(r2.error, "timed out");
    assert.equal(r2.final_text, "");
  });
});
