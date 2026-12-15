// @ts-check
// Where research downloads live, and how they reach a folder the user can use.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensurePrivateDir, qwenHome } from "../utils/fs.mjs";
import { SOURCES_FILE } from "./download.mjs";

/** The job's own folder. The agent only ever sees this one. */
export function researchDir(/** @type {string} */ jobId) {
  ensurePrivateDir(path.join(qwenHome(), "research"));
  return ensurePrivateDir(path.join(qwenHome(), "research", jobId));
}

export function defaultOutDir(/** @type {string} */ jobId) {
  return path.join(os.homedir(), "Downloads", "qwen-research", jobId);
}

/** Resolve links in the part of a path that already exists. */
function realTarget(/** @type {string} */ p) {
  const rest = [];
  let cur = p;
  while (!fs.existsSync(cur)) {
    rest.unshift(path.basename(cur));
    cur = path.dirname(cur);
  }
  return path.join(fs.realpathSync.native(cur), ...rest);
}

/**
 * Check a folder given with --out. Downloads must not land where tools pick up
 * configuration by file name, so roots and hidden folders are refused.
 * @param {string} out @param {{ cwd: string, root: string }} ctx
 */
export function resolveOutDir(out, { cwd, root }) {
  const abs = realTarget(path.resolve(cwd, out.replace(/^~(?=\/|$)/, os.homedir())));
  if ([root, cwd, fs.realpathSync.native(os.homedir()), path.parse(abs).root].includes(abs)) throw new Error(`--out must be a subfolder for the downloads, for example --out assets/images (got ${abs})`);
  const inside = path.relative(root, abs);
  const shown = inside.startsWith("..") ? abs : inside;
  if (shown.split(path.sep).some((s) => /^\.[^.]/.test(s) || s === "node_modules")) throw new Error(`--out must not be inside a hidden folder or node_modules: ${abs}`);
  if (fs.existsSync(abs) && !fs.statSync(abs).isDirectory()) throw new Error(`--out is not a folder: ${abs}`);
  return abs;
}

/**
 * Copy new files to the user's folder. Existing files are never overwritten.
 * @param {string} from @param {string[]} files @param {string} outDir
 * One file that cannot be copied does not stop the others.
 * @returns {{ name: string, path: string | null, error?: string }[]}
 */
export function deliver(from, files, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  return files.map((name) => {
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    for (let i = 1; i < 1000; i++) {
      const target = path.join(outDir, i === 1 ? name : `${stem}-${i}${ext}`);
      try {
        fs.copyFileSync(path.join(from, name), target, fs.constants.COPYFILE_EXCL);
        return { name, path: target };
      } catch (err) {
        if (/** @type {any} */ (err).code !== "EEXIST") return { name, path: null, error: /** @type {Error} */ (err).message };
      }
    }
    return { name, path: null, error: `too many files named ${name} in ${outDir}` };
  });
}

/**
 * The download log, written by the tool server. The agent cannot write files.
 * @returns {{ file: string, url: string, type: string, bytes: number, sha256: string, error: string }[]}
 */
export function readSources(/** @type {string} */ dir) {
  let text = "";
  try {
    text = fs.readFileSync(path.join(dir, SOURCES_FILE), "utf8");
  } catch {
    return [];
  }
  return text.split("\n").slice(1).filter(Boolean).map((line) => {
    const [file, url, type, bytes, sha256, error] = [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((m) => m[1].replace(/""/g, '"'));
    // The log marks values a spreadsheet would run as a formula.
    const plain = (/** @type {string} */ v) => v.replace(/^'(?=['=+\-@])/, "");
    return { file: plain(file), url, type, bytes: Number(bytes), sha256, error };
  });
}
