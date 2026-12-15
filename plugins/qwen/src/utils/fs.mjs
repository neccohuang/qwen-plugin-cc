// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

/** Root directory for all plugin state. Never inside a repository. */
export function qwenHome() {
  if (process.env.QWEN_PLUGIN_HOME) return path.resolve(process.env.QWEN_PLUGIN_HOME);
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "qwen-plugin");
}

/** mkdir -p with 0700 and tighten an existing dir we own. */
export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) throw new Error(`refusing to use symlinked state directory: ${dir}`);
    if ((st.mode & 0o077) !== 0 && st.uid === process.getuid?.()) fs.chmodSync(dir, 0o700);
  } catch (err) {
    if (/symlinked/.test(String(err))) throw err;
  }
  return dir;
}

/** Atomic write (tmp file + rename) with 0600 permissions. */
export function writeFileAtomic(file, data) {
  ensurePrivateDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export function writeJsonAtomic(file, value) {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (/** @type {any} */ (err).code === "ENOENT") return fallback;
    throw new Error(`cannot parse ${file}: ${/** @type {Error} */ (err).message}`);
  }
}

export function appendPrivate(file, line) {
  ensurePrivateDir(path.dirname(file));
  fs.appendFileSync(file, line, { mode: 0o600 });
}

/**
 * Cross-process mutex using an exclusive mkdir. Stale locks (holder pid dead or
 * older than staleMs) are broken.
 */
export async function withLock(lockDir, fn, { timeoutMs = 15000, staleMs = 600000 } = {}) {
  const start = Date.now();
  ensurePrivateDir(path.dirname(lockDir));
  for (;;) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 });
      fs.writeFileSync(path.join(lockDir, "owner"), String(process.pid), { mode: 0o600 });
      break;
    } catch (err) {
      if (/** @type {any} */ (err).code !== "EEXIST") throw err;
      let stale = false;
      try {
        const st = fs.statSync(lockDir);
        const owner = Number(fs.readFileSync(path.join(lockDir, "owner"), "utf8"));
        stale = Date.now() - st.mtimeMs > staleMs || (Number.isInteger(owner) && owner > 0 && !pidAlive(owner));
      } catch {
        // owner file not yet written; treat as fresh unless old
        try { stale = Date.now() - fs.statSync(lockDir).mtimeMs > staleMs; } catch { stale = false; }
      }
      if (stale) {
        fs.rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for lock ${lockDir}`);
      await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {any} */ (err).code === "EPERM";
  }
}
