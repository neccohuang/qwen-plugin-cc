import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { src, makeRepo, sh, writeFiles, read, rmrf, tmpDir } from "../helpers.mjs";

const wt = await src("worktree/worktree.mjs");
const g = await src("git/git.mjs");
const { defaultConfig } = await src("config/config.mjs");

let wtRoot;
const repos = [];
before(() => { wtRoot = tmpDir("qwen-wtroot-"); });
after(() => { repos.forEach(rmrf); rmrf(wtRoot); });

function config() {
  const c = defaultConfig();
  c.worktree.root = wtRoot;
  return c;
}
let n = 0;
const jobId = () => `job-wt${String(++n).padStart(4, "0")}-${Math.floor(Math.random() * 0xffff).toString(16).padStart(4, "0")}`;
function repo(files) {
  const r = makeRepo(files ?? { "a.txt": "a\n", "b.txt": "b\n" });
  repos.push(r);
  return r;
}
/** Fingerprint of the main checkout: HEAD, branch, porcelain status and file contents. */
function fingerprint(r) {
  const files = {};
  for (const f of sh(r, "ls-files", "-z", "-co", "--exclude-standard").split("\0").filter(Boolean)) files[f] = fs.existsSync(path.join(r, f)) ? read(r, f) : "<missing>";
  return { head: g.headCommit(r), branch: g.currentBranch(r), status: sh(r, "status", "--porcelain"), files, stash: sh(r, "stash", "list") };
}

describe("createJobWorktree", () => {
  test("clean repo -> new worktree on its own branch at HEAD", () => {
    const r = repo();
    const id = jobId();
    const head = g.headCommit(r);
    const w = wt.createJobWorktree({ cwd: r, jobId: id, config: config() });
    assert.equal(w.path, path.join(wtRoot, id));
    assert.equal(w.branch, `qwen/${id}`);
    assert.equal(w.baseCommit, head);
    assert.equal(w.originalHead, head);
    assert.equal(w.mainRoot, r);
    assert.equal(w.includedUncommitted, 0);
    assert.equal(g.currentBranch(w.path), `qwen/${id}`);
    assert.equal(read(w.path, "a.txt"), "a\n");
    assert.equal(g.currentBranch(r), "main");
  });

  test("dirty repo without a choice throws DIRTY_WORKTREE and leaves the main tree untouched", () => {
    const r = repo();
    writeFiles(r, { "a.txt": "user edit\n", "untracked.txt": "u" });
    sh(r, "add", "b.txt");
    const before = fingerprint(r);
    const id = jobId();
    assert.throws(() => wt.createJobWorktree({ cwd: r, jobId: id, config: config() }), (err) => {
      assert.equal(err.code, "DIRTY_WORKTREE");
      assert.match(err.message, /--include-uncommitted/);
      assert.match(err.message, /untracked\.txt/);
      return true;
    });
    assert.deepEqual(fingerprint(r), before);
    assert.equal(fs.existsSync(path.join(wtRoot, id)), false);
    assert.equal(g.branchExists(r, `qwen/${id}`), false);
  });

  test("--exclude-uncommitted starts from HEAD only", () => {
    const r = repo();
    writeFiles(r, { "a.txt": "user edit\n", "untracked.txt": "u" });
    const before = fingerprint(r);
    const w = wt.createJobWorktree({ cwd: r, jobId: jobId(), config: config(), uncommitted: "exclude" });
    assert.equal(read(w.path, "a.txt"), "a\n");
    assert.equal(fs.existsSync(path.join(w.path, "untracked.txt")), false);
    assert.equal(w.includedUncommitted, 0);
    assert.deepEqual(fingerprint(r), before);
  });

  test("--include-uncommitted copies untracked files into a snapshot commit on the job branch; main tree unchanged", () => {
    const r = repo({ "a.txt": "a\n" });
    writeFiles(r, { "dir/new 檔.txt": "untracked\n", "top.txt": "t" });
    const before = fingerprint(r);
    const id = jobId();
    const w = wt.createJobWorktree({ cwd: r, jobId: id, config: config(), uncommitted: "include" });
    assert.equal(read(w.path, "dir/new 檔.txt"), "untracked\n");
    assert.equal(read(w.path, "top.txt"), "t");
    assert.equal(w.includedUncommitted, 2);
    assert.notEqual(w.baseCommit, w.originalHead);
    assert.equal(g.headCommit(w.path), w.baseCommit);
    assert.deepEqual(g.statusEntries(w.path), [], "snapshot committed, worktree clean");
    assert.match(sh(w.path, "log", "-1", "--format=%s"), new RegExp(`qwen\\(${id}\\): snapshot of uncommitted changes`));
    assert.equal(sh(r, "rev-parse", `qwen/${id}~1`).trim(), w.originalHead);
    assert.equal(g.currentBranch(r), "main");
    assert.deepEqual(fingerprint(r), before);
  });

  test("--include-uncommitted copies tracked modifications (staged + unstaged + deletions)", () => {
    const r = repo({ "a.txt": "a\n", "b.txt": "b\n", "gone.txt": "g\n" });
    writeFiles(r, { "a.txt": "unstaged edit\n", "b.txt": "staged edit\n", "dir/new.txt": "untracked\n" });
    sh(r, "add", "b.txt");
    fs.rmSync(path.join(r, "gone.txt"));
    const before = fingerprint(r);
    const w = wt.createJobWorktree({ cwd: r, jobId: jobId(), config: config(), uncommitted: "include" });
    assert.deepEqual(fingerprint(r), before, "main tree untouched");
    assert.equal(read(w.path, "dir/new.txt"), "untracked\n");
    assert.equal(read(w.path, "a.txt"), "unstaged edit\n");
    assert.equal(read(w.path, "b.txt"), "staged edit\n");
    assert.equal(fs.existsSync(path.join(w.path, "gone.txt")), false);
    assert.deepEqual(g.statusEntries(w.path), []);
  });

  test("refuses existing branch, non-repo and unborn HEAD", () => {
    const r = repo();
    const id = jobId();
    sh(r, "branch", `qwen/${id}`);
    assert.throws(() => wt.createJobWorktree({ cwd: r, jobId: id, config: config() }), /already exists/);
    const plain = tmpDir();
    repos.push(plain);
    assert.throws(() => wt.createJobWorktree({ cwd: plain, jobId: jobId(), config: config() }), /requires a git repository/);
    const unborn = tmpDir();
    repos.push(unborn);
    sh(unborn, "init", "-q");
    assert.throws(() => wt.createJobWorktree({ cwd: unborn, jobId: jobId(), config: config() }), /unborn/);
  });

  test("default worktree root is a sibling of the repo", () => {
    const c = defaultConfig();
    assert.equal(wt.defaultWorktreeRoot(c, "/x/proj"), "/x/proj-worktrees");
    c.worktree.root = "/custom/root";
    assert.equal(wt.defaultWorktreeRoot(c, "/x/proj"), "/custom/root");
  });
});

describe("commitJobChanges", () => {
  test("commits on the job branch", () => {
    const r = repo();
    const id = jobId();
    const w = wt.createJobWorktree({ cwd: r, jobId: id, config: config() });
    writeFiles(w.path, { "a.txt": "agent change\n", "added.txt": "x" });
    const res = wt.commitJobChanges({ wtPath: w.path, jobId: id, message: "fix bug\nlong body", expectedBranch: w.branch });
    assert.match(res.commit, /^[0-9a-f]{40}$/);
    assert.equal(sh(w.path, "log", "-1", "--format=%s").trim(), `qwen(${id}): fix bug`);
    assert.deepEqual(g.statusEntries(w.path), []);
    assert.equal(read(r, "a.txt"), "a\n", "main checkout untouched");
  });

  test("no changes -> no commit", () => {
    const r = repo();
    const id = jobId();
    const w = wt.createJobWorktree({ cwd: r, jobId: id, config: config() });
    assert.deepEqual(wt.commitJobChanges({ wtPath: w.path, jobId: id, message: "m", expectedBranch: w.branch }), { commit: null, reason: "no changes" });
  });

  test("refuses when worktree is on an unexpected branch", () => {
    const r = repo();
    const id = jobId();
    const w = wt.createJobWorktree({ cwd: r, jobId: id, config: config() });
    writeFiles(w.path, { "a.txt": "x" });
    const res = wt.commitJobChanges({ wtPath: w.path, jobId: id, message: "m", expectedBranch: "qwen/other" });
    assert.equal(res.commit, null);
    assert.match(res.reason, /refusing to commit/);
    assert.equal(g.statusEntries(w.path).length, 1, "nothing committed");
  });

  test("refuses to commit on main/master even if expected", () => {
    const r = repo();
    writeFiles(r, { "a.txt": "x" });
    const head = g.headCommit(r);
    const res = wt.commitJobChanges({ wtPath: r, jobId: "job-x", message: "m", expectedBranch: "main" });
    assert.equal(res.commit, null);
    assert.match(res.reason, /main\/master/);
    assert.equal(g.headCommit(r), head);
  });

  test("refuses on detached HEAD", () => {
    const r = repo();
    sh(r, "checkout", "-q", "--detach");
    writeFiles(r, { "a.txt": "x" });
    assert.match(wt.commitJobChanges({ wtPath: r, jobId: "j", message: "m", expectedBranch: "qwen/j" }).reason, /detached HEAD/);
  });
});

describe("removeJobWorktree", () => {
  test("refuses a dirty worktree and keeps the files", () => {
    const r = repo();
    const w = wt.createJobWorktree({ cwd: r, jobId: jobId(), config: config() });
    writeFiles(w.path, { "wip.txt": "unsaved work" });
    const res = wt.removeJobWorktree({ mainRoot: r, wtPath: w.path, branch: w.branch });
    assert.equal(res.removed, false);
    assert.match(res.reason, /uncommitted/);
    assert.equal(read(w.path, "wip.txt"), "unsaved work");
  });

  test("removes a clean worktree, keeps the branch unless asked, deletes only merged branches", () => {
    const r = repo();
    const w = wt.createJobWorktree({ cwd: r, jobId: jobId(), config: config() });
    assert.deepEqual(wt.removeJobWorktree({ mainRoot: r, wtPath: w.path, branch: w.branch }), { removed: true, branchDeleted: false });
    assert.equal(fs.existsSync(w.path), false);
    assert.equal(g.branchExists(r, w.branch), true);

    const id2 = jobId();
    const w2 = wt.createJobWorktree({ cwd: r, jobId: id2, config: config() });
    writeFiles(w2.path, { "z.txt": "z" });
    wt.commitJobChanges({ wtPath: w2.path, jobId: id2, message: "z", expectedBranch: w2.branch });
    const res = wt.removeJobWorktree({ mainRoot: r, wtPath: w2.path, branch: w2.branch, deleteBranch: true });
    assert.equal(res.removed, true);
    assert.equal(res.branchDeleted, false, "unmerged branch kept (-d, not -D)");
    assert.equal(g.branchExists(r, w2.branch), true);
  });

  test("missing path", () => {
    assert.equal(wt.removeJobWorktree({ mainRoot: repo(), wtPath: path.join(wtRoot, "nope"), branch: "x" }).removed, false);
  });
});

describe("mergeAdvice", () => {
  function setup() {
    const r = repo({ "shared.txt": "line1\nline2\nline3\n", "other.txt": "o\n" });
    const id = jobId();
    const w = wt.createJobWorktree({ cwd: r, jobId: id, config: config() });
    return { r, id, w };
  }

  test("no overlap -> clean", () => {
    const { r, id, w } = setup();
    writeFiles(w.path, { "branch-only.txt": "b" });
    wt.commitJobChanges({ wtPath: w.path, jobId: id, message: "b", expectedBranch: w.branch });
    writeFiles(r, { "other.txt": "main change\n" });
    sh(r, "commit", "-qam", "main");
    const a = wt.mergeAdvice({ mainRoot: r, branch: w.branch, baseCommit: w.baseCommit });
    assert.equal(a.target, "main");
    assert.deepEqual(a.overlap, []);
    assert.equal(a.mergeTree, "clean");
    assert.ok(a.advice.some((l) => l.includes("No overlapping changes")));
    assert.ok(a.advice.some((l) => l.includes("merge --no-ff") && l.includes("never merges")));
    assert.equal(g.headCommit(r), sh(r, "rev-parse", "main").trim(), "nothing merged");
  });

  test("same file changed on both sides -> overlap + conflict", () => {
    const { r, id, w } = setup();
    writeFiles(w.path, { "shared.txt": "line1\nBRANCH\nline3\n" });
    wt.commitJobChanges({ wtPath: w.path, jobId: id, message: "b", expectedBranch: w.branch });
    writeFiles(r, { "shared.txt": "line1\nMAIN\nline3\n" });
    sh(r, "commit", "-qam", "main");
    const mainHead = g.headCommit(r);
    const a = wt.mergeAdvice({ mainRoot: r, branch: w.branch, baseCommit: w.baseCommit });
    assert.deepEqual(a.overlap, ["shared.txt"]);
    assert.equal(a.mergeTree, "conflicts");
    assert.deepEqual(a.conflicted, ["shared.txt"]);
    assert.ok(a.advice.some((l) => l.includes("would conflict in: shared.txt")));
    assert.equal(g.headCommit(r), mainHead);
    assert.equal(read(r, "shared.txt"), "line1\nMAIN\nline3\n");
    assert.deepEqual(g.statusEntries(r), []);
  });

  test("overlap that merges cleanly is reported as overlap with clean merge-tree", () => {
    const { r, id, w } = setup();
    writeFiles(w.path, { "shared.txt": "BRANCH\nline2\nline3\n" });
    wt.commitJobChanges({ wtPath: w.path, jobId: id, message: "b", expectedBranch: w.branch });
    writeFiles(r, { "shared.txt": "line1\nline2\nMAIN\n" });
    sh(r, "commit", "-qam", "main");
    const a = wt.mergeAdvice({ mainRoot: r, branch: w.branch, baseCommit: w.baseCommit });
    assert.deepEqual(a.overlap, ["shared.txt"]);
    assert.equal(a.mergeTree, "clean");
    assert.ok(a.advice.some((l) => l.includes("main also changed: shared.txt")));
  });
});

describe("useExistingWorktree", () => {
  test("accepts a linked worktree, rejects main checkout and foreign dirs", () => {
    const r = repo();
    const w = wt.createJobWorktree({ cwd: r, jobId: jobId(), config: config() });
    const u = wt.useExistingWorktree({ cwd: r, wtPath: w.path });
    assert.equal(u.path, w.path);
    assert.equal(u.branch, w.branch);
    assert.throws(() => wt.useExistingWorktree({ cwd: r, wtPath: r }), /linked worktree/);
    const other = tmpDir();
    repos.push(other);
    assert.throws(() => wt.useExistingWorktree({ cwd: r, wtPath: other }), /not a worktree/);
  });
});
