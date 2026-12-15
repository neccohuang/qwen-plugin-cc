// @ts-check
// Configuration: schema, defaults, validation, migration, global + project merge.
import fs from "node:fs";
import path from "node:path";
import { qwenHome, readJson, writeJsonAtomic, ensurePrivateDir } from "../utils/fs.mjs";

export const CONFIG_SCHEMA_VERSION = 2;
export const PROJECT_CONFIG_FILE = ".qwen-plugin.json";

/** Bash commands the agent may run in write mode (Claude Code permission rule syntax). */
export const DEFAULT_ALLOWED_BASH = [
  "git status *", "git status", "git diff *", "git diff", "git log *", "git log", "git show *",
  "git branch --show-current", "git rev-parse *", "git ls-files *", "git ls-files",
  "ls *", "ls", "pwd", "wc *",
  "npm test *", "npm test", "npm run test *", "npm run test", "npm run lint *", "npm run lint", "npm run build", "npm run typecheck",
  "npx tsc *", "npx vitest *", "npx jest *",
  "pnpm test *", "pnpm test", "yarn test *", "yarn test",
  "node --test *", "node --test", "node --check *",
  "python -m pytest *", "python3 -m pytest *", "pytest *", "pytest",
  "go test *", "go build *", "go vet *", "cargo test *", "cargo build *", "cargo check *",
  "make test", "make test *", "make", "make build",
];

/**
 * Extra commands when runtime.allowLocalServer is on. They run project code,
 * like the test commands above, but keep running until the job ends.
 */
export const LOCAL_SERVER_BASH = [
  "npm start", "npm start *", "npm run start", "npm run start *", "npm run dev", "npm run dev *", "npm run serve", "npm run serve *", "npm run preview", "npm run preview *",
  "pnpm start", "pnpm start *", "pnpm dev", "pnpm dev *", "yarn start", "yarn start *", "yarn dev", "yarn dev *",
  "python3 -m http.server", "python3 -m http.server *",
];

/** @param {string} cmd */
export function isServerCommand(cmd) {
  const c = cmd.trim();
  return LOCAL_SERVER_BASH.some((r) => (r.endsWith(" *") ? c.startsWith(r.slice(0, -1)) : c === r));
}

export const LOCAL_SERVER_WARNING =
  "runtime.allowLocalServer is on: commands run by Qwen in write jobs can open ports (also ones visible to your local network) and connect to every service on this computer, such as local databases or admin tools. Internet access stays blocked. Turn it off with: /qwen:config set runtime.allowLocalServer false";

/** Always denied, even if a user adds an overlapping allow rule (deny wins). */
export const DEFAULT_DENIED_BASH = [
  "git push *", "git push", "git reset --hard *", "git reset --hard", "git clean *",
  "git checkout -- *", "git restore *", "git rebase *", "git merge *", "git branch -D *", "git branch -d *",
  "git worktree *", "git remote *", "git config *", "git commit *", "git tag *", "git stash *",
  "sudo *", "su *", "rm -rf *", "chmod *", "chown *", "curl *", "wget *", "ssh *", "scp *", "nc *",
  "security *", "osascript *", "open *", "npm publish *", "npm install *", "npm i *", "pnpm add *", "yarn add *",
  "pip install *", "claude *", "env", "env *", "printenv *", "printenv",
];

export const PERMISSION_MODES = ["read-only", "write"];
/** Ordered from least to most private. */
export const RETURN_MODES = ["full", "summary", "local"];
/** auto = per task kind, see effortFor(). */
export const EFFORTS = ["auto", "low", "medium", "high", "xhigh", "max"];
export const PROVIDERS = ["claude-code", "opencode"];
export const CREDENTIAL_PROVIDERS = ["auto", "keychain", "secret-tool", "env"];

export function defaultConfig() {
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    gateway: {
      baseUrl: "",
      authType: "bearer",
      credentialProvider: "auto",
      allowHttpLoopback: false,
      requestTimeoutSeconds: 600, // local models can need minutes to process a long prompt
      maxRetries: 2,
      disableExperimentalBetas: true,
    },
    models: {
      default: "",
      available: [],
      autoDiscovery: true,
    },
    runtime: {
      provider: "claude-code",
      claudePath: "",
      timeoutSeconds: 1800,
      maxTurns: 150,
      effort: "auto",
      maxConcurrentJobs: 1,
      autocompactTokens: 0,
      sandbox: true,
      allowLocalServer: false,
    },
    security: {
      allowCloudFallback: false,
      defaultPermissionMode: "read-only",
      telemetry: false,
      allowedBashCommands: [...DEFAULT_ALLOWED_BASH],
      deniedBashCommands: [...DEFAULT_DENIED_BASH],
      allowedNetworkDomains: [],
    },
    worktree: {
      enabled: true,
      root: "",
      branchPrefix: "qwen/",
      autoCommit: true,
      autoMerge: false,
    },
    results: {
      returnMode: "summary",
      maxOutputChars: 20000,
    },
  };
}

/**
 * Field descriptors: [path, type, extra]. Used for validation and `config set`.
 * @type {Array<[string, "string"|"boolean"|"integer"|"string[]"|"enum", any?]>}
 */
const FIELDS = [
  ["gateway.baseUrl", "string"],
  ["gateway.authType", "enum", ["bearer", "x-api-key"]],
  ["gateway.credentialProvider", "enum", CREDENTIAL_PROVIDERS],
  ["gateway.allowHttpLoopback", "boolean"],
  ["gateway.requestTimeoutSeconds", "integer", [5, 3600]],
  ["gateway.maxRetries", "integer", [0, 10]],
  ["gateway.disableExperimentalBetas", "boolean"],
  ["models.default", "string"],
  ["models.available", "string[]"],
  ["models.autoDiscovery", "boolean"],
  ["runtime.provider", "enum", PROVIDERS],
  ["runtime.claudePath", "string"],
  ["runtime.timeoutSeconds", "integer", [30, 86400]],
  ["runtime.maxTurns", "integer", [1, 500]],
  ["runtime.effort", "enum", EFFORTS],
  ["runtime.maxConcurrentJobs", "integer", [1, 16]],
  ["runtime.autocompactTokens", "integer", [0, 10000000]],
  ["runtime.sandbox", "boolean"],
  ["runtime.allowLocalServer", "boolean"],
  ["security.allowCloudFallback", "boolean"],
  ["security.defaultPermissionMode", "enum", PERMISSION_MODES],
  ["security.telemetry", "boolean"],
  ["security.allowedBashCommands", "string[]"],
  ["security.deniedBashCommands", "string[]"],
  ["security.allowedNetworkDomains", "string[]"],
  ["worktree.enabled", "boolean"],
  ["worktree.root", "string"],
  ["worktree.branchPrefix", "string"],
  ["worktree.autoCommit", "boolean"],
  ["worktree.autoMerge", "boolean"],
  ["results.returnMode", "enum", RETURN_MODES],
  ["results.maxOutputChars", "integer", [1000, 1000000]],
];

/**
 * Keys a repository may set in its own .qwen-plugin.json. Anything that could
 * redirect traffic, widen permissions or weaken security is global-only, so a
 * malicious repository cannot reconfigure the agent that reads it.
 */
const PROJECT_ALLOWED = new Set([
  "models.default",
  "runtime.timeoutSeconds",
  "runtime.maxTurns",
  "runtime.effort",
  "results.returnMode",
  "worktree.branchPrefix",
]);

export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;

export function isValidModelId(id) {
  return typeof id === "string" && MODEL_ID_RE.test(id);
}

function getPath(obj, p) {
  return p.split(".").reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function setPath(obj, p, value) {
  const keys = p.split(".");
  let o = obj;
  for (const k of keys.slice(0, -1)) {
    if (typeof o[k] !== "object" || o[k] === null) o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
}

/** @returns {string[]} list of validation errors */
export function validateConfig(cfg) {
  const errors = [];
  if (cfg.schemaVersion !== CONFIG_SCHEMA_VERSION) errors.push(`schemaVersion must be ${CONFIG_SCHEMA_VERSION}`);
  for (const [p, type, extra] of FIELDS) {
    const v = getPath(cfg, p);
    if (v === undefined) {
      errors.push(`${p} is missing`);
      continue;
    }
    if (type === "string" && typeof v !== "string") errors.push(`${p} must be a string`);
    if (type === "boolean" && typeof v !== "boolean") errors.push(`${p} must be a boolean`);
    if (type === "integer") {
      if (!Number.isInteger(v)) errors.push(`${p} must be an integer`);
      else if (extra && (v < extra[0] || v > extra[1])) errors.push(`${p} must be between ${extra[0]} and ${extra[1]}`);
    }
    if (type === "enum" && !extra.includes(v)) errors.push(`${p} must be one of ${extra.join(", ")}`);
    if (type === "string[]" && (!Array.isArray(v) || v.some((x) => typeof x !== "string"))) errors.push(`${p} must be an array of strings`);
  }
  // Hard security invariants: these can be read but never enabled.
  if (cfg.security?.allowCloudFallback !== false) errors.push("security.allowCloudFallback must be false (cloud fallback is not supported)");
  if (cfg.security?.telemetry !== false) errors.push("security.telemetry must be false (telemetry is not supported)");
  if (cfg.worktree?.autoMerge !== false) errors.push("worktree.autoMerge must be false (merging always requires a human)");
  if (cfg.models?.default && !isValidModelId(cfg.models.default)) errors.push(`models.default is not a valid model id: ${cfg.models.default}`);
  for (const m of cfg.models?.available ?? []) if (!isValidModelId(m)) errors.push(`models.available contains invalid id: ${m}`);
  for (const r of [...(cfg.security?.allowedBashCommands ?? []), ...(cfg.security?.deniedBashCommands ?? [])]) {
    if (typeof r !== "string") continue; // already reported by the type check
    if (/[()]/.test(r) || r.trim() === "" || r.trim() === "*") errors.push(`invalid bash rule: "${r}"`);
  }
  const ac = cfg.runtime?.autocompactTokens;
  if (Number.isInteger(ac) && ac !== 0 && ac < 100000) errors.push("runtime.autocompactTokens must be 0 (auto) or at least 100000 (Claude Code minimum)");
  for (const d of cfg.security?.allowedNetworkDomains ?? []) {
    if (!/^(\*\.)?[A-Za-z0-9.-]+$/.test(d)) errors.push(`invalid network domain: ${d}`);
  }
  if (cfg.gateway?.baseUrl) {
    try {
      checkGatewayUrl(cfg.gateway.baseUrl, cfg.gateway.allowHttpLoopback);
    } catch (err) {
      errors.push(/** @type {Error} */ (err).message);
    }
  }
  return errors;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Validates and normalises a gateway base URL. Throws on anything unsafe. */
export function checkGatewayUrl(raw, allowHttpLoopback = false) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`gateway.baseUrl is not a valid URL`);
  }
  if (u.username || u.password) throw new Error("gateway.baseUrl must not contain credentials");
  if (u.search || u.hash) throw new Error("gateway.baseUrl must not contain a query string or fragment");
  if (u.protocol === "http:") {
    if (!(allowHttpLoopback && LOOPBACK_HOSTS.has(u.hostname))) {
      throw new Error("gateway.baseUrl must use https:// (plain http is only allowed for loopback hosts with gateway.allowHttpLoopback=true)");
    }
  } else if (u.protocol !== "https:") {
    throw new Error("gateway.baseUrl must use https://");
  }
  let s = u.toString().replace(/\/+$/, "");
  // Users often paste the full messages URL; Claude Code appends /v1/messages itself.
  s = s.replace(/\/v1(\/messages)?$/, "");
  return s;
}

/** Migrate any older on-disk shape to the current schema. */
export function migrateConfig(raw) {
  const cfg = raw && typeof raw === "object" ? structuredClone(raw) : {};
  const version = Number.isInteger(cfg.schemaVersion) ? cfg.schemaVersion : 0;
  if (version > CONFIG_SCHEMA_VERSION) {
    throw new Error(`config schemaVersion ${version} is newer than this plugin supports (${CONFIG_SCHEMA_VERSION}); upgrade the plugin`);
  }
  if (version < 1) {
    // v0 = the draft format from the requirements document (no schemaVersion,
    // runtime.maxConcurrentJobs etc. already present). Fill gaps from defaults.
    cfg.schemaVersion = 1;
  }
  if (version < 2) {
    // The config file stores every value, so improved defaults only reach
    // existing users here. Values the user changed are left alone.
    if (cfg.runtime?.maxTurns === 50) cfg.runtime.maxTurns = 150;
    const v1Bash = DEFAULT_ALLOWED_BASH.filter((r) => r !== "node --check *");
    if (JSON.stringify(cfg.security?.allowedBashCommands) === JSON.stringify(v1Bash)) cfg.security.allowedBashCommands = [...DEFAULT_ALLOWED_BASH];
    cfg.schemaVersion = 2;
  }
  return deepMerge(defaultConfig(), cfg);
}

function deepMerge(base, over) {
  if (Array.isArray(over)) return [...over];
  if (typeof over !== "object" || over === null) return over === undefined ? base : over;
  const out = Array.isArray(base) ? [] : { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = typeof v === "object" && v !== null && !Array.isArray(v) && typeof base?.[k] === "object" && base[k] !== null
      ? deepMerge(base[k], v)
      : Array.isArray(v) ? [...v] : v;
  }
  return out;
}

export function globalConfigPath() {
  return path.join(qwenHome(), "config.json");
}

export function loadGlobalConfig() {
  const file = globalConfigPath();
  const raw = readJson(file, null);
  const cfg = migrateConfig(raw);
  if (raw && raw.schemaVersion !== cfg.schemaVersion) saveGlobalConfig(cfg);
  return cfg;
}

export function saveGlobalConfig(cfg) {
  const errors = validateConfig(cfg);
  if (errors.length) throw new Error(`invalid configuration:\n- ${errors.join("\n- ")}`);
  ensurePrivateDir(qwenHome());
  writeJsonAtomic(globalConfigPath(), cfg);
}

/** Load project config (restricted keys only). Unknown/forbidden keys become warnings. */
export function loadProjectConfig(projectRoot) {
  const warnings = [];
  const values = {};
  if (!projectRoot) return { values, warnings, file: null };
  const file = path.join(projectRoot, PROJECT_CONFIG_FILE);
  if (!fs.existsSync(file)) return { values, warnings, file: null };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    warnings.push(`ignored ${PROJECT_CONFIG_FILE}: ${/** @type {Error} */ (err).message}`);
    return { values, warnings, file };
  }
  const walk = (obj, prefix) => {
    for (const [k, v] of Object.entries(obj || {})) {
      const p = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === "object" && !Array.isArray(v)) walk(v, p);
      else if (PROJECT_ALLOWED.has(p)) values[p] = v;
      else warnings.push(`${PROJECT_CONFIG_FILE}: "${p}" can only be set in the global config; ignored`);
    }
  };
  walk(raw, "");
  return { values, warnings, file };
}

/** Effective config = global + permitted project overrides, validated. */
export function loadEffectiveConfig(projectRoot) {
  const global = loadGlobalConfig();
  const project = loadProjectConfig(projectRoot);
  const effective = structuredClone(global);
  for (const [p, v] of Object.entries(project.values)) {
    if (p === "results.returnMode" && RETURN_MODES.indexOf(v) < RETURN_MODES.indexOf(global.results.returnMode)) {
      project.warnings.push(`${PROJECT_CONFIG_FILE}: results.returnMode may only be stricter than the global setting (${global.results.returnMode}); ignored`);
      continue;
    }
    const known = new Set(validateConfig(effective));
    setPath(effective, p, v);
    const errors = validateConfig(effective).filter((e) => !known.has(e));
    if (errors.length) {
      setPath(effective, p, getPath(global, p));
      project.warnings.push(`project override rejected: ${errors.join("; ")}`);
    }
  }
  return { config: effective, warnings: project.warnings, projectFile: project.file };
}

/** Parse a CLI string value into the field's type. */
export function coerceValue(p, raw) {
  const field = FIELDS.find(([fp]) => fp === p);
  if (!field) throw new Error(`unknown config key: ${p}. Known keys: ${FIELDS.map((f) => f[0]).join(", ")}`);
  const [, type] = field;
  if (type === "boolean") {
    if (/^(true|1|yes|on)$/i.test(raw)) return true;
    if (/^(false|0|no|off)$/i.test(raw)) return false;
    throw new Error(`${p} expects true/false`);
  }
  if (type === "integer") {
    const n = Number(raw);
    if (!Number.isInteger(n)) throw new Error(`${p} expects an integer`);
    return n;
  }
  if (type === "string[]") {
    const t = raw.trim();
    if (t.startsWith("[")) return JSON.parse(t);
    return t === "" ? [] : t.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return raw;
}

export function setConfigValue(cfg, p, raw) {
  const next = structuredClone(cfg);
  let value = coerceValue(p, raw);
  if (p === "gateway.baseUrl" && value) value = checkGatewayUrl(value, next.gateway.allowHttpLoopback);
  setPath(next, p, value);
  const errors = validateConfig(next);
  if (errors.length) throw new Error(errors.join("; "));
  return next;
}

export function configKeys() {
  return FIELDS.map(([p, type, extra]) => ({ key: p, type, extra, projectAllowed: PROJECT_ALLOWED.has(p) }));
}

export { getPath, setPath };
