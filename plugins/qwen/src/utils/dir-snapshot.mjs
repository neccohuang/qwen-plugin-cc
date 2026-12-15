// @ts-check
// Bounded before/after comparison for directories that are not git repositories.
import fs from "node:fs";
import path from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules"]);

/**
 * @param {string} root
 * @param {{ maxFiles?: number }} [opts]
 * @returns {{ files: Map<string, string>, complete: boolean, skipped: string[] }}
 *   complete is false when the limit was hit or something was unreadable;
 *   a comparison based on it would not be trustworthy.
 */
export function snapshotDir(root, { maxFiles = 20000 } = {}) {
  /** @type {Map<string, string>} */
  const files = new Map();
  /** @type {string[]} */
  const skipped = [];
  const stack = [""];
  while (stack.length) {
    const rel = /** @type {string} */ (stack.pop());
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      return { files, complete: false, skipped };
    }
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) skipped.push(child);
        else stack.push(child);
        continue;
      }
      if (files.size >= maxFiles) return { files, complete: false, skipped };
      try {
        // Symlinks are compared as links, never followed. ctime cannot be set back by a program.
        const st = fs.lstatSync(path.join(root, child));
        files.set(child, `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`);
      } catch {
        return { files, complete: false, skipped };
      }
    }
  }
  return { files, complete: true, skipped };
}

/** @param {Map<string,string>} before @param {Map<string,string>} after */
export function changedFiles(before, after) {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((n) => before.get(n) !== after.get(n)).sort();
}
