// @ts-check
// Saves downloaded files as inert data inside the job's own folder.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Log of every download, kept next to the files. */
export const SOURCES_FILE = "sources.csv";

// AI tools and package managers act on these names wherever they find them.
const ACTIVE_NAMES = /^(claude(\.local)?\.md|agents\.md|gemini\.md|skill\.md|package\.json|makefile|sources\.csv)$/i;

const EXT = /** @type {Record<string, string>} */ ({
  "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp", "image/avif": ".avif", "image/svg+xml": ".svg", "image/x-icon": ".ico", "image/vnd.microsoft.icon": ".ico",
  "application/pdf": ".pdf", "application/zip": ".zip", "application/json": ".json", "text/plain": ".txt", "text/csv": ".csv", "text/html": ".html", "text/css": ".css",
  "video/mp4": ".mp4", "video/webm": ".webm", "audio/mpeg": ".mp3", "font/woff2": ".woff2", "font/woff": ".woff", "font/ttf": ".ttf",
});

/** A plain file name: no directories, no hidden files, no control characters. */
export function safeFileName(/** @type {string} */ name) {
  const base = String(name).normalize("NFC").split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩<>:"|?*]/g, "").replace(/^[.\s-]+/, "").replace(/[.\s]+$/, "");
  const ext = path.extname(clean).slice(0, 12);
  // Limit in bytes: file systems allow 255, and CJK characters take three.
  let stem = clean.slice(0, clean.length - path.extname(clean).length);
  while (Buffer.byteLength(stem) > 150) stem = [...stem].slice(0, -1).join("");
  return stem ? stem + ext : "";
}

/** @param {{ url: string, contentType: string, disposition: string, wanted?: string }} r */
export function chooseName({ url, contentType, disposition, wanted }) {
  const decode = (/** @type {string} */ s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  };
  const star = disposition.match(/filename\*=(?:UTF-8'[^']*')([^;]+)/i)?.[1];
  const header = star ? decode(star) : disposition.match(/filename="?([^";]+)"?/i)?.[1];
  const fromUrl = safeFileName(decode(new URL(url).pathname));
  const real = EXT[contentType.split(";")[0].trim().toLowerCase()];
  const original = safeFileName(header ?? "") || fromUrl;
  let name = safeFileName(wanted ?? "") || original || "download";
  const ext = path.extname(name).toLowerCase();
  const same = ext === real || (real === ".jpg" && ext === ".jpeg");
  // For media the real type wins; otherwise only fill in a missing extension.
  if (real && !same && (!ext || /^image\//i.test(contentType))) name = (/^\.(jpe?g|png|gif|webp|avif|svg|ico)$/.test(ext) ? name.slice(0, -ext.length) : name) + real;
  else if (!ext && path.extname(original)) name += path.extname(original);
  return ACTIVE_NAMES.test(name) ? `downloaded-${name}` : name;
}

/**
 * Write without ever overwriting or following a link.
 * @param {string} dir @param {string} name @param {Buffer} body @param {string} sourceUrl
 * @returns {{ file: string, bytes: number, sha256: string }}
 */
export function saveFile(dir, name, body, sourceUrl) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; i < 1000; i++) {
    const file = i === 1 ? name : `${stem}-${i}${ext}`;
    const full = path.join(dir, file);
    try {
      fs.writeFileSync(full, body, { flag: "wx", mode: 0o600 }); // never executable
    } catch (err) {
      if (/** @type {any} */ (err).code === "EEXIST") continue;
      throw err;
    }
    // Same mark browsers set: macOS then checks the file before opening it.
    if (process.platform === "darwin") spawnSync("/usr/bin/xattr", ["-w", "com.apple.quarantine", `0081;${Math.floor(Date.now() / 1000).toString(16)};qwen-plugin-cc;`, full]);
    return { file, bytes: body.length, sha256: createHash("sha256").update(body).digest("hex") };
  }
  throw new Error(`too many files named ${name}`);
}
