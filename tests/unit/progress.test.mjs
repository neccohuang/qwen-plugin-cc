import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-progress-"));
process.env.QWEN_PLUGIN_HOME = path.join(home, "state");
const root = new URL("../../plugins/qwen/", import.meta.url);
const { describeActivity, progressReader } = await import(new URL("src/jobs/progress.mjs", root).href);
const { processIdentity } = await import(new URL("src/jobs/process.mjs", root).href);

const running = { status: "running", return_mode: "summary" };

test("activity names the step, never commands, model text or control characters", () => {
  const say = (e, job = running) => describeActivity(job, e ? [e] : []);
  assert.equal(say(null), "waiting for the model");
  assert.equal(say(null, { status: "queued" }), "waiting to start");
  assert.equal(say({ type: "progress", phase: "thinking" }), "thinking");
  assert.equal(say({ type: "progress", phase: "writing tool input" }), "writing");
  assert.equal(say({ type: "tool_use", name: "Edit", input: { file_path: "/x/src/a.js" } }), "editing a.js");
  assert.equal(say({ type: "tool_use", name: "Edit", input: { file_path: "/x/a\u001b[31m\n\u202eb.js" } }), "editing a[31mb.js");
  assert.equal(say({ type: "tool_use", name: "Bash", input: { command: "echo secret" } }), "running a command");
  assert.equal(say({ type: "tool_use", name: "constructor" }), "working");
  assert.equal(say({ type: "text", text: "secret" }), "answering");
  assert.equal(say({ type: "tool_result", name: "Bash", output: "secret" }), "waiting for the model");
  assert.equal(say({ type: "tool_use", name: "Edit", input: { file_path: "/x/private.js" } }, { status: "running", return_mode: "local" }), "working");
});

test("reader lists only living jobs of its session and creates nothing", () => {
  const read = progressReader("s1");
  assert.deepEqual(read(), []);
  assert.equal(fs.existsSync(process.env.QWEN_PLUGIN_HOME), false);

  const me = processIdentity(process.pid);
  const worker = { pid: process.pid, started: me.started, marker: "node" };
  const add = (n, rec) => {
    const id = `job-aaaaaaaa-000${n}`;
    const dir = path.join(process.env.QWEN_PLUGIN_HOME, "jobs", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "job.json"), JSON.stringify({ job_id: id, kind: "fix", status: "running", return_mode: "summary", parent_session_id: "s1", created_at: new Date(Date.now() - 1000 * (10 - n)).toISOString(), worker, ...rec }));
    return dir;
  };
  const one = add(1, {});
  fs.writeFileSync(path.join(one, "events.jsonl"), `${JSON.stringify({ type: "text", text: "x".repeat(40000) })}\n${JSON.stringify({ type: "tool_use", name: "Read", input: { file_path: "b.js" } })}\n`);
  add(2, { status: "completed" });
  add(3, { parent_session_id: "other" });
  add(4, { worker: { ...worker, started: "Thu Jan  1 00:00:00 1970" } });
  assert.deepEqual(read().map((j) => j.id), ["job-aaaaaaaa-0001"]);
  assert.match(read()[0].label, /^Qwen fix · reading b\.js$/);
  assert.match(read()[0].elapsed, /^\d+s$/);
  add(1, { status: "completed" });
  assert.deepEqual(read(), []);
});

test("progress script ends when nothing is active", () => {
  const script = fileURLToPath(new URL("scripts/progress.mjs", root));
  const r = spawnSync(process.execPath, [script, "0"], { encoding: "utf8", timeout: 10000, env: { ...process.env, CLAUDE_CODE_SESSION_ID: "s1" } });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""]);
});

test.after(() => fs.rmSync(home, { recursive: true, force: true }));
