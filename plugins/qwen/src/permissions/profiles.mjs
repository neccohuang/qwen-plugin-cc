// @ts-check
// Permission profiles. Enforcement is done by the runtime's real tool and
// permission system (tools removed, allow/deny rules, sandbox), never by
// prompt wording alone.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ignoredFiles, repoRoot } from "../git/git.mjs";
import { LOCAL_SERVER_BASH } from "../config/config.mjs";
import { minimatch } from "../utils/glob.mjs";

/** Passed on the command line, so the list must stay well below ARG_MAX. */
const MAX_DENIED_PATHS = 1000;

export const NPM_REGISTRY = "registry.npmjs.org";
const NPM_INSTALL_BASH = ["npm install --ignore-scripts", "npm install --ignore-scripts *", "npm ci --ignore-scripts"];

const WEB_SERVER = fileURLToPath(new URL("../../scripts/web-tools-server.mjs", import.meta.url));

/** Files the agent must never edit, regardless of scope. */
export const PROTECTED_PATHS = [".git/**", ".git", ".claude/**", ".mcp.json", ".qwen-plugin.json", ".gitmodules", ".github/workflows/**"];

/** Files that usually hold secrets. Templates such as .env.example are not included. */
const SECRET_FILE = /(^|\/)(\.env(\.(?!example$|sample$|template$|dist$)[^/]*)?|\.npmrc|\.netrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.[a-z]+)?|service-account[^/]*\.json|[^/]+\.(pem|key|p12|pfx|keystore|jks))$/i;

function ignoredBelow(/** @type {string} */ workDir) {
  try {
    return repoRoot(workDir) ? ignoredFiles(workDir).map((p) => p.replace(/\/$/, "")) : [];
  } catch {
    return [];
  }
}

/**
 * Git-ignored secret files. Changes to them appear in no diff and cannot be
 * undone with git, so a job may only write them when the scope names them.
 * @param {string} workDir @param {string[]} scope
 */
export function protectedSecrets(workDir, scope) {
  const named = new Set(scope.map((g) => g.replace(/^\.\//, "")));
  return ignoredBelow(workDir).filter((p) => SECRET_FILE.test(p) && !named.has(p));
}

/** Validate an allowed-scope glob: relative, no traversal, no rule syntax. */
export function validateScope(glob) {
  if (typeof glob !== "string" || !glob.trim()) return "empty scope entry";
  if (path.isAbsolute(glob) || glob.startsWith("~") || glob.startsWith("/")) return `scope must be relative to the working directory: ${glob}`;
  if (glob.split(/[\\/]/).includes("..")) return `scope must not contain "..": ${glob}`;
  if (/[()\s,]/.test(glob)) return `scope must not contain spaces, commas or parentheses: ${glob}`;
  return null;
}

/**
 * @param {"read-only"|"write"|"web"} mode
 * @param {{ config:any, scope?: string[], workDir: string, stateDir: string, domains?: string[], npmCache?: string, webTools?: string[], loginDir?: string }} opts
 *   domains: hosts the user approved for this one job
 */
export function buildProfile(mode, { config, scope = [], workDir, stateDir, domains = [], npmCache, webTools = ["fetch_page"], loginDir }) {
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
  if (mode === "web") {
    // Web access and project access never meet in one job: workDir is a folder
    // of its own, and --restricted confines Read/Glob/Grep to it.
    const names = webTools.map((t) => `mcp__web__${t}`);
    const tools = ["Read", "Glob", "Grep", ...names];
    return {
      mode,
      tools,
      builtinTools: ["Read", "Glob", "Grep"],
      requiredTools: names,
      allowedTools: tools,
      disallowedTools: ["Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Agent", "Task"],
      mcpServers: {
        web: {
          command: process.execPath,
          args: [WEB_SERVER, workDir, webTools.join(","), ...(loginDir ? [loginDir] : [])],
          ...(process.env.QWEN_WEB_TEST_ALLOW_LOOPBACK === "1" ? { env: { QWEN_WEB_TEST_ALLOW_LOOPBACK: "1" } } : {}),
        },
      },
      settings: sandboxSettings(config, workDir, stateDir, { readOnly: true }),
      description: `web: may ${webTools.includes("download") ? "read web pages and save files into its own folder" : "read web pages"}${loginDir ? " of one site, with the login in a separate Chrome window" : ""}; no access to the project, no commands`,
    };
  }
  if (mode !== "write") throw new Error(`unknown permission mode: ${mode}`);
  // Without the sandbox, commands could write anywhere; a scoped job then gets no Bash.
  const denyWrite = deniedWrites(workDir, scope);
  const bash = denyWrite !== null && (config.runtime.sandbox || !scope.length);
  const localServer = config.runtime.allowLocalServer === true;
  if (domains.length && !config.runtime.sandbox) throw new Error("--allow-domain needs the sandbox (runtime.sandbox=true); without it the network is not restricted at all");
  // Install scripts of packages stay off; everything still runs in the sandbox.
  const npm = domains.includes(NPM_REGISTRY);
  const bashCommands = bash ? [...new Set([...sec.allowedBashCommands, ...(localServer ? LOCAL_SERVER_BASH : []), ...(npm ? NPM_INSTALL_BASH : [])])] : [];
  const deniedCommands = npm ? sec.deniedBashCommands.filter((/** @type {string} */ c) => c !== "npm install *") : sec.deniedBashCommands;
  const fileRules = scope.length ? scope.flatMap((g) => [`Edit(${g})`, `Write(${g})`]) : ["Edit", "Write"];
  // Names with rule syntax in them cannot be written as a rule; the sandbox still covers them.
  const secrets = protectedSecrets(workDir, scope).filter((p) => !/[()[\]*?{}!\\]/.test(p)).slice(0, 200);
  const protectedRules = [...PROTECTED_PATHS, ...secrets].flatMap((p) => [`Edit(${p})`, `Write(${p})`]);
  return {
    mode,
    tools: ["Read", "Glob", "Grep", "Edit", "Write", ...(bash ? ["Bash"] : [])],
    allowedTools: ["Read", "Glob", "Grep", ...fileRules, ...bashCommands.map((c) => `Bash(${c})`)],
    bashCommands,
    localServer: bash && localServer,
    domains,
    ...(npm && npmCache ? { env: { npm_config_cache: npmCache, npm_config_ignore_scripts: "true", npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" } } : {}),
    disallowedTools: [
      ...deniedCommands.map((/** @type {string} */ c) => `Bash(${c})`),
      ...protectedRules,
      "WebFetch",
      "WebSearch",
      "Agent",
      "Task",
      "NotebookEdit",
    ],
    settings: sandboxSettings(config, workDir, stateDir, { readOnly: false, denyWrite: denyWrite ?? [], localServer, domains, extraWrite: npm && npmCache ? [npmCache] : [] }),
    description: `write: file edits ${scope.length ? `limited to ${scope.join(", ")}` : "limited to the working directory"}; Bash limited to an allow-list${config.runtime.sandbox ? `, sandboxed (${localServer ? "local servers and local services allowed, no internet" : domains.length ? `network limited to ${domains.join(", ")}` : "no network"}, writes only inside the working directory)` : ""}`,
  };
}

function sandboxSettings(config, workDir, stateDir, { readOnly, denyWrite = [], localServer = false, domains = /** @type {string[]} */ ([]), extraWrite = /** @type {string[]} */ ([]) }) {
  if (!config.runtime.sandbox) return {};
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
      filesystem: {
        allowWrite: readOnly ? [] : [workDir, ...extraWrite],
        ...(denyWrite.length ? { denyWrite } : {}),
        denyRead: [stateDir],
      },
      network: { allowedDomains: [...new Set([...config.security.allowedNetworkDomains, ...domains])], ...(localServer ? { allowLocalBinding: true } : {}) },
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
  out.push(...protectedSecrets(workDir, scope).map((p) => path.join(workDir, p)));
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
    const ignored = new Set(ignoredBelow(workDir));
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
