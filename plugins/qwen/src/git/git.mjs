// @ts-check
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

// Never let repository-controlled config spawn helpers for our own git calls.
const SAFE_GIT_ARGS = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.pager=cat"];

// Filter drivers configured by the user (e.g. Git LFS) still run during
// diff/add/checkout, so they must never see the gateway credential.
function envWithoutSecrets() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(QWEN_GATEWAY_API_KEY|ANTHROPIC_.*|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_MESSAGING_TOKEN)$/.test(k)));
}

/** @returns {{status:number, stdout:string, stderr:string}} */
export function git(cwd, args, { input, allowFail = true, maxBuffer = 64 * 1024 * 1024 } = {}) {
  const isDiff = args[0] === "diff";
  // No repository-configured diff/textconv programs; renames are listed as
  // delete + add so no changed path is ever hidden.
  const argv = isDiff ? ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", ...args.slice(1)] : args;
  const r = spawnSync("git", [...SAFE_GIT_ARGS, ...argv], {
    cwd,
    encoding: "utf8",
    input,
    maxBuffer,
    env: { ...envWithoutSecrets(), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
  });
  const out = { status: r.status ?? (r.error ? 127 : 1), stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? String(r.error) : "") };
  // `git diff` exits 0/1 normally; anything else must not be mistaken for "no changes".
  if (isDiff && out.status > 1) throw new Error(`git diff failed: ${out.stderr.trim()}`);
  if (!allowFail && out.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${out.stderr.trim()}`);
  return out;
}

export function repoRoot(cwd) {
  const r = git(cwd, ["rev-parse", "--show-toplevel"]);
  return r.status === 0 ? fs.realpathSync.native(r.stdout.trim()) : null;
}

/** Main repository root even when called from inside a linked worktree. */
export function mainRepoRoot(cwd) {
  const r = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (r.status !== 0) return null;
  const common = r.stdout.trim();
  return fs.realpathSync.native(path.dirname(common));
}

export function headCommit(cwd) {
  const r = git(cwd, ["rev-parse", "--verify", "-q", "HEAD"]);
  return r.status === 0 ? r.stdout.trim() : null;
}

/** HEAD, or the empty tree in a repository without commits. */
export function headOrEmptyTree(cwd) {
  return headCommit(cwd) ?? git(cwd, ["hash-object", "-t", "tree", "/dev/null"]).stdout.trim();
}

export function currentBranch(cwd) {
  const r = git(cwd, ["branch", "--show-current"]);
  return r.status === 0 ? r.stdout.trim() || null : null;
}

export function projectId(root) {
  return createHash("sha256").update(root).digest("hex").slice(0, 12);
}

/** Parsed `git status --porcelain=v1 -z` including untracked files. */
export function statusEntries(cwd) {
  const r = git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  // An unreadable repository must never look like a clean one.
  if (r.status !== 0) throw new Error(`git status failed: ${r.stderr.trim()}`);
  const parts = r.stdout.split("\0").filter(Boolean);
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const code = p.slice(0, 2);
    const file = p.slice(3);
    const entry = { code, path: file, from: null };
    if (code[0] === "R" || code[0] === "C") entry.from = parts[++i];
    entries.push(entry);
  }
  return entries;
}

/** Paths ignored by git that exist in the checkout (directories collapsed). */
export function ignoredEntries(cwd) {
  const r = git(cwd, ["status", "--porcelain=v1", "-z", "--ignored", "--untracked-files=normal"], { allowFail: false });
  return r.stdout.split("\0").filter((l) => l.startsWith("!! ")).map((l) => l.slice(3));
}

/**
 * Git-ignored files below cwd, relative to it. Unlike ignoredEntries this also
 * finds them inside untracked folders; fully ignored folders are one entry.
 */
export function ignoredFiles(/** @type {string} */ cwd) {
  return git(cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], { allowFail: false }).stdout.split("\0").filter(Boolean);
}

function hashFile(abs) {
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return `link:${fs.readlinkSync(abs)}`;
    if (!st.isFile()) return `other:${st.mode}`;
    return createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
  } catch {
    return "missing";
  }
}

/**
 * Snapshot of the working tree used to detect what the agent actually changed
 * (independent of what the model claims). Records HEAD and a content hash of
 * every dirty/untracked path.
 */
export function snapshot(cwd) {
  const head = headCommit(cwd);
  const files = {};
  for (const e of statusEntries(cwd)) files[e.path] = hashFile(path.join(cwd, e.path));
  return { head, files };
}

/** Files whose content differs between two snapshots (or were committed in between). */
export function changedBetween(cwd, before, after) {
  const changed = new Set();
  const keys = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  for (const k of keys) {
    // undefined = path was clean (matched HEAD) at that moment. Clean->dirty,
    // dirty->clean (e.g. the agent reverted the user's edit) and dirty->dirty
    // with different content all count as changes.
    if (before.files[k] !== after.files[k]) changed.add(k);
  }
  if (before.head && after.head && before.head !== after.head) {
    const r = git(cwd, ["diff", "--name-only", "-z", before.head, after.head]);
    for (const f of r.stdout.split("\0").filter(Boolean)) changed.add(f);
  }
  return [...changed].sort();
}

/** Diff of the working tree (tracked + untracked) against a base commit. */
export function diffAgainst(cwd, base) {
  // Intent-to-add is avoided (it mutates the index); untracked files are
  // rendered with --no-index against /dev/null.
  const tracked = git(cwd, ["diff", "--no-color", "--no-ext-diff", base ?? headOrEmptyTree(cwd)]).stdout;
  const untracked = statusEntries(cwd).filter((e) => e.code === "??").map((e) => e.path);
  let extra = "";
  for (const f of untracked.slice(0, 200)) {
    extra += git(cwd, ["diff", "--no-color", "--no-index", "--", "/dev/null", f]).stdout;
  }
  return tracked + extra;
}

export function diffStat(cwd, base) {
  const r = git(cwd, ["diff", "--numstat", "-z", base ?? headOrEmptyTree(cwd)]);
  const stats = [];
  const parts = r.stdout.split("\0").filter(Boolean);
  for (const p of parts) {
    const m = p.match(/^(\d+|-)\t(\d+|-)\t(.*)$/s);
    if (m) stats.push({ path: m[3], added: m[1] === "-" ? null : Number(m[1]), removed: m[2] === "-" ? null : Number(m[2]) });
  }
  return stats;
}

export function hasUncommittedChanges(cwd) {
  return statusEntries(cwd).length > 0;
}

export function branchExists(cwd, branch) {
  return git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0;
}

export function isValidBranchName(cwd, branch) {
  return git(cwd, ["check-ref-format", "--branch", branch]).status === 0;
}

/** @returns {Array<{path:string, head:string|null, branch:string|null, locked:boolean, prunable:boolean}>} */
export function listWorktrees(cwd) {
  const r = git(cwd, ["worktree", "list", "--porcelain", "-z"]);
  const out = [];
  let cur = null;
  for (const line of r.stdout.split("\0")) {
    if (line.startsWith("worktree ")) {
      cur = { path: line.slice(9), head: null, branch: null, locked: false, prunable: false };
      out.push(cur);
    } else if (cur && line.startsWith("HEAD ")) cur.head = line.slice(5);
    else if (cur && line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (cur && line.startsWith("locked")) cur.locked = true;
    else if (cur && line.startsWith("prunable")) cur.prunable = true;
  }
  return out;
}

/**
 * Files changed on a job branch vs. its base, and files changed on the target
 * since that base: the overlap is a merge-conflict risk. Also runs a real
 * `git merge-tree` (no working tree changes) when available.
 */
export function conflictReport(cwd, { base, branch, target }) {
  const ours = git(cwd, ["diff", "--name-only", "-z", `${base}...${branch}`]).stdout.split("\0").filter(Boolean);
  const theirs = git(cwd, ["diff", "--name-only", "-z", `${base}...${target}`]).stdout.split("\0").filter(Boolean);
  const overlap = ours.filter((f) => theirs.includes(f));
  const mt = git(cwd, ["merge-tree", "--write-tree", "--name-only", "--no-messages", target, branch]);
  let mergeTree = "unknown";
  let conflicted = [];
  if (mt.status === 0) mergeTree = "clean";
  else if (mt.status === 1) {
    mergeTree = "conflicts";
    conflicted = mt.stdout.split("\n").slice(1).filter(Boolean);
  }
  return { filesOnBranch: ours, filesOnTarget: theirs, overlap, mergeTree, conflicted };
}
