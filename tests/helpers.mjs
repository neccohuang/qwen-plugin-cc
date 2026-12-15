// Shared test helpers. Zero dependencies.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGIN_SRC = path.join(ROOT, "plugins", "qwen", "src");

/** Dynamic import of a plugin module by its path relative to plugins/qwen/src. */
export function src(rel) {
  return import(pathToFileURL(path.join(PLUGIN_SRC, rel)).href);
}

/** Fresh real-path temp dir (macOS /var -> /private/var resolved). */
export function tmpDir(prefix = "qwen-test-") {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function rmrf(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {}
}

/**
 * Point the plugin's state directory at a fresh temp dir. Returns a restore
 * function. Never lets tests touch ~/.config/qwen-plugin.
 */
export function isolateHome() {
  const prev = process.env.QWEN_PLUGIN_HOME;
  const dir = tmpDir("qwen-home-");
  process.env.QWEN_PLUGIN_HOME = dir;
  return {
    dir,
    restore() {
      if (prev === undefined) delete process.env.QWEN_PLUGIN_HOME;
      else process.env.QWEN_PLUGIN_HOME = prev;
      rmrf(dir);
    },
  };
}

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_TERMINAL_PROMPT: "0",
};

/** Run git in a test repo; throws on failure. */
export function sh(cwd, ...args) {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "init.defaultBranch=main", ...args], {
    cwd,
    encoding: "utf8",
    env: GIT_ENV,
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

/** Create a temp git repo on branch main with one commit containing `files`. */
export function makeRepo(files = { "README.md": "hello\n" }) {
  const dir = tmpDir("qwen-repo-");
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.name", "Test");
  sh(dir, "config", "user.email", "test@example.invalid");
  sh(dir, "config", "commit.gpgsign", "false");
  writeFiles(dir, files);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-q", "-m", "initial");
  return dir;
}

export function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
}

export function read(dir, rel) {
  return fs.readFileSync(path.join(dir, rel), "utf8");
}

export function mode(p) {
  return fs.statSync(p).mode & 0o777;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until truthy or timeout. */
export async function waitFor(fn, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("waitFor timed out");
    await sleep(intervalMs);
  }
}
