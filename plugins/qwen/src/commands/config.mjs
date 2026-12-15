// @ts-check
import { loadGlobalConfig, saveGlobalConfig, setConfigValue, loadEffectiveConfig, configKeys, getPath, globalConfigPath, defaultConfig, isValidModelId, LOCAL_SERVER_WARNING } from "../config/config.mjs";
import { getApiKey, deleteApiKey } from "../credentials/credentials.mjs";
import { listGatewayModels } from "../gateway/client.mjs";
import { repoRoot } from "../git/git.mjs";
import { UserError } from "../jobs/launcher.mjs";

export async function configCommand(tokens) {
  const [sub = "show", ...rest] = tokens;
  if (sub === "show" || sub === "--json") {
    const { config, warnings, projectFile } = loadEffectiveConfig(repoRoot(process.cwd()) ?? process.cwd());
    const cred = getApiKey(config);
    const view = { file: globalConfigPath(), projectFile, apiKey: cred.key ? `present (${cred.source})` : `missing (${cred.source})`, config, warnings };
    if (tokens.includes("--json")) return JSON.stringify(view, null, 2);
    return ["## Qwen plugin configuration", "", `- global: ${view.file}`, `- project overrides: ${projectFile ?? "(none)"}`, `- API key: ${view.apiKey}`, ...warnings.map((w) => `- ⚠ ${w}`), "", "```json", JSON.stringify(config, null, 2), "```", "", "Change with: /qwen:config set <key> <value>   ·   keys: /qwen:config keys"].join("\n");
  }
  if (sub === "keys") {
    return ["| key | type | project override |", "|---|---|---|", ...configKeys().map((k) => `| ${k.key} | ${k.type}${k.type === "enum" || (k.type === "integer" && k.extra) ? ` (${Array.isArray(k.extra) ? k.extra.join(k.type === "integer" ? "–" : ", ") : ""})` : ""} | ${k.projectAllowed ? "yes" : "no"} |`)].join("\n");
  }
  if (sub === "get") {
    const [key] = rest;
    if (!key) throw new UserError("usage: /qwen:config get <key>");
    return JSON.stringify(getPath(loadEffectiveConfig(repoRoot(process.cwd()) ?? process.cwd()).config, key) ?? null, null, 2);
  }
  if (sub === "set") {
    const [key, ...valueParts] = rest;
    if (!key || !valueParts.length) throw new UserError("usage: /qwen:config set <key> <value>");
    if (/apikey|api_key|token|secret/i.test(key)) throw new UserError("API keys are never stored in config. Use /qwen:setup --set-key.");
    const next = setConfigValue(loadGlobalConfig(), key, valueParts.join(" "));
    saveGlobalConfig(next);
    const warn = key === "runtime.allowLocalServer" && next.runtime.allowLocalServer ? `\n⚠ ${LOCAL_SERVER_WARNING}` : "";
    return `${key} = ${JSON.stringify(getPath(next, key))}${warn}`;
  }
  if (sub === "reset") {
    const [key] = rest;
    const cfg = loadGlobalConfig();
    if (!key) throw new UserError("usage: /qwen:config reset <key>  (resets one key to its default)");
    const def = getPath(defaultConfig(), key);
    if (def === undefined) throw new UserError(`unknown key ${key}`);
    const next = setConfigValue(cfg, key, Array.isArray(def) ? JSON.stringify(def) : String(def));
    saveGlobalConfig(next);
    return `${key} reset to ${JSON.stringify(def)}`;
  }
  if (sub === "delete-key") {
    return deleteApiKey(loadGlobalConfig()) ? "API key deleted from the credential store." : "No stored API key was found (or the provider is env).";
  }
  throw new UserError(`unknown config subcommand: ${sub}. Use show | keys | get | set | reset | delete-key`);
}

export async function modelsCommand(tokens) {
  const cfg = loadGlobalConfig();
  const cred = getApiKey(cfg);
  let discovered = null;
  let note = "";
  if (cfg.gateway.baseUrl && cred.key && cfg.models.autoDiscovery) {
    try {
      discovered = await listGatewayModels(cfg, cred.key);
      if (discovered) {
        cfg.models.available = discovered.filter(isValidModelId);
        saveGlobalConfig(cfg);
      } else note = "gateway has no GET /v1/models; showing configured list";
    } catch (err) {
      note = `discovery failed: ${/** @type {Error} */ (err).message}`;
    }
  } else if (!cfg.gateway.baseUrl) note = "gateway not configured (run /qwen:setup)";
  const models = cfg.models.available;
  if (tokens.includes("--json")) return JSON.stringify({ default: cfg.models.default || null, available: models, source: discovered ? "gateway" : "config", note: note || undefined }, null, 2);
  const L = ["## Qwen models", "", `source: ${discovered ? "gateway (GET /v1/models)" : "configuration"}${note ? ` — ${note}` : ""}`, ""];
  if (!models.length) L.push("(no models known — set one with /qwen:model <id>)");
  for (const m of models) L.push(`- ${m}${m === cfg.models.default ? "  ← default" : ""}`);
  if (cfg.models.default && !models.includes(cfg.models.default)) L.push(`- ${cfg.models.default}  ← default (not reported by gateway)`);
  return L.join("\n");
}

export async function modelCommand(tokens) {
  const id = tokens.find((t) => !t.startsWith("--"));
  const cfg = loadGlobalConfig();
  if (!id) return `Default model: ${cfg.models.default || "(not set)"}\nSet with: /qwen:model <model-id>`;
  if (!isValidModelId(id)) throw new UserError(`invalid model id: ${id}`);
  const warn = cfg.models.available.length && !cfg.models.available.includes(id) ? `\n⚠ ${id} is not in the discovered model list (${cfg.models.available.join(", ")}). Saved anyway; the gateway will reject it if unknown.` : "";
  cfg.models.default = id;
  if (!cfg.models.available.includes(id) && !cfg.models.autoDiscovery) cfg.models.available.push(id);
  saveGlobalConfig(cfg);
  return `Default Qwen model set to ${id}. This affects Qwen jobs only; your main Claude model is unchanged.${warn}`;
}
