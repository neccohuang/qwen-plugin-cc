// @ts-check
// Permission profiles. Enforcement is done by the runtime's real tool and
// permission system (tools removed, allow/deny rules, sandbox), never by
// prompt wording alone.
import fs from "node:fs";
import path from "node:path";
import { ignoredEntries } from "../git/git.mjs";
import { LOCAL_SERVER_BASH } from "../config/config.mjs";
import { minimatch } from "../utils/glob.mjs";

/** Passed on the command line, so the list must stay well below ARG_MAX. */
const MAX_DENIED_PATHS = 1000;

/** Files the agent must never edit, regardless of scope. */
export const PROTECTED_PATHS = [".git/**", ".git", ".claude/**", ".mcp.json", ".qwen-plugin.json", ".gitmodules", ".github/workflows/**"];

/** Validate an allowed-scope glob: relative, no traversal, no rule syntax. */
export function validateScope(glob) {
  if (typeof glob !== "string" || !glob.trim()) return "empty scope entry";
  if (path.isAbsolute(glob) || glob.startsWith("~") || glob.startsWith("/")) return `scope must be relative to the working directory: ${glob}`;
  if (glob.split(/[\\/]/).includes("..")) return `scope must not contain "..": ${glob}`;
  if (/[()\s,]/.test(glob)) return `scope must not contain spaces, commas or parentheses: ${glob}`;
  return null;
}

/**
 * @param {"read-only"|"write"} mode
 * @param {{ config:any, scope?: string[], workDir: string, stateDir: string }} opts
 */
export function buildProfile(mode, { config, scope = [], workDir, stateDir }) {
  for (const s of scope) {
    const err = validateScope(s);
    if (err) throw new Error(err);
  }
  const sec = config.security;
  if (mode === "read-only") {
    return {
      mode,
      tools: ["Read", "Glob", "Grep"],
      allowedTools: ["Read", "Glob", "Grep"],
      disallowedTools: ["Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Agent", "Task"],
      settings: sandboxSettings(config, workDir, stateDir, { readOnly: true }),
      description: "read-only: only Read/Glob/Grep tools exist in the agent; Bash, Edit and Write are removed",
    };
  }
  if (mode !== "write") throw new Error(`unknown permission mode: ${mode}`);
  // Without the sandbox, commands could write anywhere; a scoped job then gets no Bash.
  const denyWrite = deniedWrites(workDir, scope);
  const bash = denyWrite !== null && (config.runtime.sandbox || !scope.length);
  const localServer = config.runtime.allowLocalServer === true;
  const bashCommands = bash ? [...new Set([...sec.allowedBashCommands, ...(localServer ? LOCAL_SERVER_BASH : [])])] : [];
  const fileRules = scope.length ? scope.flatMap((g) => [`Edit(${g})`, `Write(${g})`]) : ["Edit", "Write"];
  const protectedRules = PROTECTED_PATHS.flatMap((p) => [`Edit(${p})`, `Write(${p})`]);
  return {
    mode,
    tools: ["Read", "Glob", "Grep", "Edit", "Write", ...(bash ? ["Bash"] : [])],
    allowedTools: ["Read", "Glob", "Grep", ...fileRules, ...bashCommands.map((c) => `Bash(${c})`)],
    bashCommands,
    localServer: bash && localServer,
    disallowedTools: [
      ...sec.deniedBashCommands.map((c) => `Bash(${c})`),
      ...protectedRules,
      "WebFetch",
      "WebSearch",
      "Agent",
      "Task",
      "NotebookEdit",
    ],
    settings: sandboxSettings(config, workDir, stateDir, { readOnly: false, denyWrite: denyWrite ?? [], localServer }),
    description: `write: file edits ${scope.length ? `limited to ${scope.join(", ")}` : "limited to the working directory"}; Bash limited to an allow-list${config.runtime.sandbox ? `, sandboxed (${localServer ? "local servers and local services allowed, no internet" : "no network"}, writes only inside the working directory)` : ""}`,
  };
}

function sandboxSettings(config, workDir, stateDir, { readOnly, denyWrite = [], localServer = false }) {
  if (!config.runtime.sandbox) return {};
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
      filesystem: {
        allowWrite: readOnly ? [] : [workDir],
        ...(denyWrite.length ? { denyWrite } : {}),
        denyRead: [stateDir],
      },
      network: { allowedDomains: config.security.allowedNetworkDomains, ...(localServer ? { allowLocalBinding: true } : {}) },
    },
  };
}

/**
 * Paths sandboxed commands may not write: git/tool configuration (a planted
 * hook would run outside the sandbox later) and, for scoped jobs, every
 * existing non-ignored entry outside the scope. New files created elsewhere
 * cannot be listed up front; the worker rejects those after the run.
 * @param {string} workDir
 * @param {string[]} scope
 * @returns {string[] | null} null when there are too many paths to enforce the
 *   scope on commands; the job then gets no Bash
 */
export function deniedWrites(workDir, scope) {
  if (!fs.existsSync(workDir)) return [];
  const out = PROTECTED_PATHS.map((p) => path.join(workDir, p.replace(/\/\*\*$/, "")))
    // bubblewrap cannot mask paths that do not exist
    .filter((p) => process.platform === "darwin" || fs.existsSync(p));
  if (scope.length) {
    const globs = scope.map((g) => g.replace(/^\.\//, ""));
    // "src/*.js" -> "src": only below these directories can anything match.
    const roots = globs.map((g) => {
      const parts = g.split("/");
      const i = parts.findIndex((x) => /[*?[\]{}]/.test(x));
      return (i === -1 ? parts : parts.slice(0, i)).join("/");
    });
    const wholeTrees = new Set(globs.filter((g, i) => g === (roots[i] ? `${roots[i]}/**` : "**")).map((g) => g.replace(/\/?\*\*$/, "")));
    if (wholeTrees.has("")) return [...new Set(out)];
    let ignored = new Set();
    try {
      ignored = new Set(ignoredEntries(workDir).map((p) => p.replace(/\/$/, "")));
    } catch {} // not a git repository
    /** @param {string} rel @returns {boolean} false when there are too many paths */
    const walk = (rel) => {
      for (const e of fs.readdirSync(path.join(workDir, rel), { withFileTypes: true })) {
        const child = rel ? `${rel}/${e.name}` : e.name;
        if (wholeTrees.has(child) || ignored.has(child)) continue;
        const mayContainMatch = e.isDirectory() && roots.some((r) => r === "" || r === child || r.startsWith(`${child}/`) || child.startsWith(`${r}/`));
        if (mayContainMatch) {
          if (!walk(child)) return false;
        } else if (!globs.some((g) => minimatch(child, g))) {
          out.push(path.join(workDir, child));
          if (out.length > MAX_DENIED_PATHS) return false;
        }
      }
      return true;
    };
    if (!walk("")) return null;
  }
  return [...new Set(out)];
}
