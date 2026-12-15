import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { src, makeRepo, sh, writeFiles, rmrf, tmpDir } from "../helpers.mjs";

const g = await src("git/git.mjs");
const repos = [];
const repo = (files) => { const r = makeRepo(files); repos.push(r); return r; };
after(() => repos.forEach(rmrf));

describe("statusEntries", () => {
  test("clean repo -> []", () => {
    assert.deepEqual(g.statusEntries(repo()), []);
  });

  test("modified, untracked (incl. nested dirs and unicode/space names), deleted", () => {
    const r = repo({ "a.txt": "a\n", "del.txt": "d\n" });
    writeFiles(r, { "a.txt": "changed\n", "new dir/檔案 1.txt": "x", "deep/x/y.js": "y" });
    fs.rmSync(path.join(r, "del.txt"));
    const byPath = Object.fromEntries(g.statusEntries(r).map((e) => [e.path, e.code]));
    assert.deepEqual(byPath, { "a.txt": " M", "del.txt": " D", "new dir/檔案 1.txt": "??", "deep/x/y.js": "??" });
  });

  test("staged renames report from/to", () => {
    const r = repo({ "old.txt": "content\n" });
    sh(r, "mv", "old.txt", "new.txt");
    const e = g.statusEntries(r);
    assert.equal(e.length, 1);
    assert.equal(e[0].code[0], "R");
    assert.equal(e[0].path, "new.txt");
    assert.equal(e[0].from, "old.txt");
  });

  test("an unreadable repository throws instead of looking clean", () => {
    const d = tmpDir();
    repos.push(d);
    assert.throws(() => g.statusEntries(d), /git status failed/);
    assert.equal(g.repoRoot(d), null);
  });
});

describe("repo helpers", () => {
  test("repoRoot, headCommit, currentBranch, projectId, branchExists, isValidBranchName", () => {
    const r = repo();
    fs.mkdirSync(path.join(r, "sub"));
    assert.equal(g.repoRoot(path.join(r, "sub")), r);
    assert.equal(g.mainRepoRoot(path.join(r, "sub")), r);
    assert.match(g.headCommit(r), /^[0-9a-f]{40}$/);
    assert.equal(g.currentBranch(r), "main");
    assert.match(g.projectId(r), /^[0-9a-f]{12}$/);
    assert.equal(g.branchExists(r, "main"), true);
    assert.equal(g.branchExists(r, "nope"), false);
    assert.equal(g.isValidBranchName(r, "qwen/job-1"), true);
    assert.equal(g.isValidBranchName(r, "bad..name"), false);
    assert.equal(g.hasUncommittedChanges(r), false);
  });

  test("git() refuses repo-controlled hooks", () => {
    const r = repo();
    const hook = path.join(r, ".git", "hooks", "pre-commit");
    const marker = path.join(r, "HOOK_RAN");
    fs.writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    writeFiles(r, { "x.txt": "x" });
    g.git(r, ["add", "-A"], { allowFail: false });
    g.git(r, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "m"], { allowFail: false });
    assert.equal(fs.existsSync(marker), false);
  });

  test("git() with allowFail:false throws", () => {
    assert.throws(() => g.git(repo(), ["no-such-subcommand"], { allowFail: false }), /failed/);
  });
});

describe("snapshot / changedBetween", () => {
  test("clean -> dirty (modify + new untracked)", () => {
    const r = repo({ "a.txt": "a\n" });
    const before = g.snapshot(r);
    writeFiles(r, { "a.txt": "b\n", "new.txt": "n" });
    assert.deepEqual(g.changedBetween(r, before, g.snapshot(r)), ["a.txt", "new.txt"]);
  });

  test("dirty -> clean (agent reverted the user's edit)", () => {
    const r = repo({ "a.txt": "a\n" });
    writeFiles(r, { "a.txt": "user edit\n" });
    const before = g.snapshot(r);
    writeFiles(r, { "a.txt": "a\n" });
    assert.deepEqual(g.changedBetween(r, before, g.snapshot(r)), ["a.txt"]);
  });

  test("dirty -> dirty with different content; unchanged dirty files are ignored", () => {
    const r = repo({ "a.txt": "a\n", "b.txt": "b\n" });
    writeFiles(r, { "a.txt": "v1\n", "b.txt": "user\n" });
    const before = g.snapshot(r);
    writeFiles(r, { "a.txt": "v2\n" });
    assert.deepEqual(g.changedBetween(r, before, g.snapshot(r)), ["a.txt"]);
  });

  test("no change -> []", () => {
    const r = repo();
    writeFiles(r, { "u.txt": "u" });
    assert.deepEqual(g.changedBetween(r, g.snapshot(r), g.snapshot(r)), []);
  });

  test("new commit in between is detected via HEAD diff", () => {
    const r = repo({ "a.txt": "a\n" });
    const before = g.snapshot(r);
    writeFiles(r, { "c.txt": "committed" });
    sh(r, "add", "c.txt");
    sh(r, "commit", "-q", "-m", "c");
    const after = g.snapshot(r);
    assert.notEqual(before.head, after.head);
    assert.deepEqual(g.changedBetween(r, before, after), ["c.txt"]);
  });

  test("deleted tracked file is a change", () => {
    const r = repo({ "a.txt": "a\n" });
    const before = g.snapshot(r);
    fs.rmSync(path.join(r, "a.txt"));
    assert.deepEqual(g.changedBetween(r, before, g.snapshot(r)), ["a.txt"]);
  });
});

describe("diffAgainst / diffStat", () => {
  test("includes tracked modifications", () => {
    const r = repo({ "a.txt": "a\n" });
    const base = g.headCommit(r);
    writeFiles(r, { "a.txt": "a2\n" });
    assert.match(g.diffAgainst(r, base), /\+a2/);
  });

  test("includes untracked files without touching the index", () => {
    const r = repo({ "a.txt": "a\n" });
    const base = g.headCommit(r);
    writeFiles(r, { "a.txt": "a2\n", "sub/new.txt": "brand new\n" });
    const d = g.diffAgainst(r, base);
    assert.ok(g.statusEntries(r).some((e) => e.path === "sub/new.txt" && e.code === "??"), "index untouched");
    assert.match(d, /\+a2/);
    assert.match(d, /sub\/new\.txt/);
    assert.match(d, /\+brand new/);
  });

  test("diffStat reports numstat", () => {
    const r = repo({ "a.txt": "1\n2\n3\n" });
    writeFiles(r, { "a.txt": "1\nX\n3\n4\n" });
    assert.deepEqual(g.diffStat(r), [{ path: "a.txt", added: 2, removed: 1 }]);
  });
});
