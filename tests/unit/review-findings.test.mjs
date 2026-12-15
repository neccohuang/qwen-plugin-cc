// Regression tests for defects found in the independent security review.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { src, ROOT, tmpDir, isolateHome, makeRepo, sleep } from "../helpers.mjs";

const { defaultConfig, saveGlobalConfig, loadEffectiveConfig } = await src("config/config.mjs");
const { deniedWrites, buildProfile } = await src("permissions/profiles.mjs");
const cc = await src("runtime/providers/claude-code.mjs");
const store = await src("jobs/store.mjs");
const { terminateOrphanGroup, processIdentity } = await src("jobs/process.mjs");
const { renderResult, renderJobDetail, renderJobsTable } = await src("cli/render.mjs");
const { scopeViolations } = await src("results/result.mjs");
const wt = await src("worktree/worktree.mjs");
const { git } = await src("git/git.mjs");

test("skills never use a fixed heredoc delimiter for raw user text", () => {
  const dir = path.join(ROOT, "plugins/qwen/skills");
  for (const d of fs.readdirSync(dir)) {
    const s = fs.readFileSync(path.join(dir, d, "SKILL.md"), "utf8");
    if (s.includes("--args-stdin")) assert.match(s, /<<'QWEN_ARGS_\$\{CLAUDE_SESSION_ID\}'/, d);
    assert.doesNotMatch(s, /QWEN_ARGS_EOF/, d);
  }
});

test("git helpers never see the gateway credential", () => {
  const r = makeRepo({ "a.txt": "a\n" });
  process.env.QWEN_GATEWAY_API_KEY = "leak-me-123";
  try {
    git(r, ["config", "filter.x.clean", "sh -c 'echo \"[$QWEN_GATEWAY_API_KEY]\"'"]);
    fs.writeFileSync(path.join(r, ".gitattributes"), "*.txt filter=x\n");
    fs.writeFileSync(path.join(r, "a.txt"), "b\n");
    assert.match(git(r, ["diff"]).stdout, /^\+\[\]$/m);
  } finally {
    delete process.env.QWEN_GATEWAY_API_KEY;
  }
});

test("scoped jobs: the sandbox denies existing siblings and tool configuration", () => {
  const r = makeRepo({ "src/admin/a.js": "1", "src/core.js": "1", "package.json": "{}", ".gitignore": "dist\n", "dist/x": "1" });
  const d = deniedWrites(r, ["src/admin/**"]).map((p) => path.relative(r, p));
  for (const p of ["src/core.js", "package.json", ".git"]) assert.ok(d.includes(p), p);
  for (const p of ["src", "src/admin", "dist"]) assert.ok(!d.includes(p), p);
  const config = defaultConfig();
  config.runtime.sandbox = false;
  assert.ok(!buildProfile("write", { config, scope: ["src/**"], workDir: r, stateDir: "/s" }).tools.includes("Bash"), "no sandbox + scope -> no Bash");
});

test("scoped jobs: file globs protect non-matching siblings", () => {
  const r = makeRepo({ "src/a.js": "1", "src/important.txt": "1", "src/deep/b.js": "1", "root.js": "1", "root.txt": "1" });
  const d = (/** @type {string[]} */ ...s) => deniedWrites(r, s).map((p) => path.relative(r, p));
  const one = d("src/*.js");
  for (const p of ["src/important.txt", "src/deep/b.js", "root.js"]) assert.ok(one.includes(p), p);
  assert.ok(!one.includes("src/a.js"));
  const top = d("*.js");
  assert.ok(top.includes("root.txt") && top.includes("src/a.js") && !top.includes("root.js"));
  assert.ok(!d("**").includes("root.txt"));
  const many = makeRepo(Object.fromEntries(Array.from({ length: 1100 }, (_, i) => [`m/${i}.txt`, "1"])));
  assert.equal(deniedWrites(many, ["m/*.js"]), null);
  assert.ok(!buildProfile("write", { config: defaultConfig(), scope: ["m/*.js"], workDir: many, stateDir: "/s" }).tools.includes("Bash"));
});

test("a recycled process group that is not ours is never signalled", async () => {
  const code = `const c=require("child_process").spawn(process.execPath,["-e","console.log('up');setInterval(()=>{},1e3)"],{stdio:["ignore","pipe","ignore"]});c.stdout.once("data",()=>console.log(c.pid));setInterval(()=>{},1e3)`;
  const leader = spawn(process.execPath, ["-e", code], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const childPid = Number(await new Promise((r) => leader.stdout.once("data", (d) => r(String(d)))));
  try {
    process.kill(leader.pid, "SIGKILL");
    await sleep(200);
    assert.deepEqual(await terminateOrphanGroup({ pid: leader.pid, started: new Date().toString() }, ["job-other-0001"]).then((r) => r.unknown.map((u) => u.pid)), [childPid]);
    assert.deepEqual(await terminateOrphanGroup({ pid: leader.pid, started: "Mon Jan  1 00:00:00 2024" }, ["job-other-0001"]), { clean: true, unknown: [] }, "a job from before the last boot has nothing left");
    assert.ok(processIdentity(childPid), "unrelated process survives");
  } finally {
    process.kill(childPid, "SIGKILL");
  }
});

test("scope violations include protected files and respect subdirectories", () => {
  assert.deepEqual(scopeViolations(["a.js", ".github/workflows/x.yml"], []), [".github/workflows/x.yml"]);
  assert.deepEqual(scopeViolations(["pkg/src/a.js", "pkg/b.js", "c.js"], ["src/**"], "pkg"), ["pkg/b.js", "c.js"]);
});

test("a repository can tighten but not loosen the return mode", () => {
  const { restore } = isolateHome();
  try {
    const dir = tmpDir();
    const set = (g, p) => {
      const c = defaultConfig();
      c.results.returnMode = g;
      saveGlobalConfig(c);
      fs.writeFileSync(path.join(dir, ".qwen-plugin.json"), JSON.stringify({ results: { returnMode: p } }));
      return loadEffectiveConfig(dir);
    };
    const loose = set("local", "full");
    assert.equal(loose.config.results.returnMode, "local");
    assert.equal(loose.warnings.length, 1);
    assert.equal(set("summary", "local").config.results.returnMode, "local");
  } finally {
    restore();
  }
});

test("local mode hides content in results, progress and tables", () => {
  const job = { job_id: "job-abc12345-0f0f", status: "failed", kind: "task", return_mode: "local", task: "t", error: "SECRET-CODE", result: { summary: "SECRET-CODE" }, created_at: new Date().toISOString(), working_directory: "/w" };
  const result = { error: "SECRET-CODE", files_changed: [], tests: { executed: false, runs: [] }, warnings: [], final_text: "SECRET-CODE" };
  for (const out of [renderResult(job, result), renderJobDetail(job, [{ type: "text", text: "SECRET-CODE" }]), renderJobsTable([job])]) assert.doesNotMatch(out, /SECRET-CODE/);
});

describe("worktree data safety", () => {
  const config = () => ({ ...defaultConfig(), worktree: { ...defaultConfig().worktree, root: tmpDir() } });
  test("cleanup refuses to delete ignored files unless told to", () => {
    const r = makeRepo({ ".gitignore": ".env\n" });
    const w = wt.createJobWorktree({ cwd: r, jobId: "job-aaaaaaaa-0001", config: config(), uncommitted: undefined });
    fs.writeFileSync(path.join(w.path, ".env"), "precious");
    const no = wt.removeJobWorktree({ mainRoot: r, wtPath: w.path, branch: w.branch });
    assert.equal(no.removed, false);
    assert.match(no.reason, /\.env/);
    assert.ok(fs.existsSync(path.join(w.path, ".env")));
    assert.equal(wt.removeJobWorktree({ mainRoot: r, wtPath: w.path, branch: w.branch, discardIgnored: true }).removed, true);
  });
  test("an existing worktree with the user's uncommitted work is refused", () => {
    const r = makeRepo();
    const w = wt.createJobWorktree({ cwd: r, jobId: "job-aaaaaaaa-0002", config: config(), uncommitted: undefined });
    fs.writeFileSync(path.join(w.path, "wip.txt"), "x");
    assert.throws(() => wt.useExistingWorktree({ cwd: r, wtPath: w.path }), /uncommitted changes/);
  });
});

describe("test evidence", () => {
  test("help and listing are not test runs", () => {
    for (const c of ["npm test --help", "pytest --collect-only", "jest --listTests"]) assert.equal(cc.isTestCommand(c), false, c);
  });
  test("pipes and || hide the exit status; redirects and && before do not", () => {
    for (const c of ["npm test | tail -5", "npm test || true", "npm test; echo ok"]) assert.equal(cc.hidesExitStatus(c), true, c);
    for (const c of ["npm test", "npm test 2>&1", "cd a && npm test"]) assert.equal(cc.hidesExitStatus(c), false, c);
  });
  test("a non-zero runtime exit after a successful result is a failure", () => {
    const o = { resultSeen: true, isError: false, finalText: "done", stderrTail: "", exitCode: 1, signal: null };
    assert.match(cc.describeFailure(o), /exited abnormally/);
    assert.equal(cc.describeFailure({ ...o, exitCode: 0 }), null);
  });
});

test("reconcile stops an agent that outlived its killed worker, then frees the job", async () => {
  const { restore } = isolateHome();
  const marker = `orphan-${Date.now()}`;
  // leader (own group) spawns a child that ignores SIGTERM, then is SIGKILLed
  const code = `const c=require("child_process").spawn(process.execPath,["-e","process.on('SIGTERM',()=>{});console.log('up');setInterval(()=>{},1e3)",process.argv[1]],{stdio:["ignore","pipe","ignore"]});c.stdout.once("data",()=>console.log(c.pid));setInterval(()=>{},1e3)`;
  const leader = spawn(process.execPath, ["-e", code, marker], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  try {
    const childPid = Number(await new Promise((r) => leader.stdout.once("data", (d) => r(String(d)))));
    const id = processIdentity(leader.pid);
    const job = store.createJob({ job_id: store.newJobId(), status: "running", worker: { pid: leader.pid, started: id.started, marker }, agent_session_id: marker });
    process.kill(leader.pid, "SIGKILL");
    await sleep(200);
    assert.ok(processIdentity(childPid), "orphan is alive before reconcile");
    await store.reconcile();
    assert.equal(processIdentity(childPid), null, "orphan was stopped");
    assert.equal(store.readJob(job.job_id).status, "interrupted");
    assert.deepEqual(await terminateOrphanGroup({ pid: process.pid, started: "x" }, ["x"]), { clean: true, unknown: [] }, "a live leader is never signalled");
  } finally {
    restore();
  }
});
