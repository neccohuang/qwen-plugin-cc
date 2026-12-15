// @ts-check
import { loadGlobalConfig, saveGlobalConfig, setConfigValue, checkGatewayUrl, isValidModelId, globalConfigPath } from "../config/config.mjs";
import { getApiKey, setApiKey, promptForKey, resolveProvider, ENV_KEY } from "../credentials/credentials.mjs";
import { listGatewayModels, GatewayError } from "../gateway/client.mjs";
import { getProvider } from "../runtime/index.mjs";
import { parseFlags } from "../cli/args.mjs";
import { UserError } from "../jobs/launcher.mjs";

const SPEC = {
  url: { type: "string" },
  model: { type: "string" },
  "set-key": { type: "boolean" },
  "allow-http-loopback": { type: "boolean" },
  "auth-type": { type: "string" },
  json: { type: "boolean" },
};

export async function setupCommand(tokens) {
  const { flags, positional, errors } = parseFlags(tokens, SPEC);
  if (errors.length) throw new UserError(errors.join("; "));
  // Allow "/qwen:setup https://gw.example.com" without --url.
  const url = flags.url ?? positional.find((p) => /^https?:\/\//i.test(p));
  const steps = [];
  let cfg = loadGlobalConfig();

  if (flags["allow-http-loopback"] !== undefined) cfg = setConfigValue(cfg, "gateway.allowHttpLoopback", String(flags["allow-http-loopback"]));
  if (flags["auth-type"]) cfg = setConfigValue(cfg, "gateway.authType", flags["auth-type"]);
  if (url) {
    let normalized;
    try {
      normalized = checkGatewayUrl(url, cfg.gateway.allowHttpLoopback);
    } catch (err) {
      throw new UserError(/** @type {Error} */ (err).message);
    }
    if (cfg.gateway.baseUrl && cfg.gateway.baseUrl !== normalized) steps.push(`gateway URL changed: ${cfg.gateway.baseUrl} → ${normalized}`);
    else steps.push(`gateway URL: ${normalized}`);
    cfg = setConfigValue(cfg, "gateway.baseUrl", normalized);
    saveGlobalConfig(cfg);
  }

  const out = { config_file: globalConfigPath(), gateway_url: cfg.gateway.baseUrl || null, needs: /** @type {string[]} */ ([]), steps, models: /** @type {string[]|null} */ (null), default_model: cfg.models.default || null, key: "missing", runtime: null };
  if (!cfg.gateway.baseUrl) {
    out.needs.push("gateway_url");
    return finish(out, flags.json);
  }

  // ---- API key (never through Claude) -------------------------------------
  let cred = getApiKey(cfg);
  if (!cred.key || flags["set-key"]) {
    const provider = resolveProvider(cfg);
    if (provider === "env") {
      out.needs.push("api_key");
      steps.push(`no secure credential store available; export ${ENV_KEY} in the environment that starts Claude Code, then run /qwen:setup again`);
      return finish(out, flags.json);
    }
    const prompt = await promptForKey({ gatewayUrl: cfg.gateway.baseUrl });
    if (prompt.cancelled) {
      out.needs.push("api_key");
      steps.push("API key entry was cancelled");
      return finish(out, flags.json);
    }
    if (!prompt.key) {
      out.needs.push("api_key");
      steps.push(`${prompt.unavailable ?? "could not read the key"} Run this in your own terminal instead: node "<plugin>/scripts/qwen-companion.mjs" setup --set-key`);
      return finish(out, flags.json);
    }
    const stored = setApiKey(cfg, prompt.key.trim());
    steps.push(`API key stored in ${stored.source} (entered via ${prompt.method}; never shown to Claude)`);
    cred = getApiKey(cfg);
  }
  out.key = cred.key ? `present (${cred.source})` : "missing";

  // ---- model discovery ----------------------------------------------------
  if (cred.key) {
    try {
      const ids = cfg.models.autoDiscovery ? await listGatewayModels(cfg, cred.key) : null;
      if (ids === null) steps.push("gateway does not provide GET /v1/models; set models manually with /qwen:model <id>");
      else {
        const valid = ids.filter(isValidModelId);
        cfg.models.available = valid;
        steps.push(`discovered ${valid.length} model(s) from the gateway`);
        out.models = valid;
      }
    } catch (err) {
      const msg = err instanceof GatewayError ? err.message : String(err);
      steps.push(`model discovery failed: ${msg}`);
      if (err instanceof GatewayError && (err.status === 401 || err.status === 403)) out.needs.push("valid_api_key");
    }
  }
  if (flags.model) {
    if (!isValidModelId(flags.model)) throw new UserError(`invalid model id: ${flags.model}`);
    cfg.models.default = flags.model;
    if (!cfg.models.available.includes(flags.model)) cfg.models.available.push(flags.model);
  } else if (!cfg.models.default && cfg.models.available.length === 1) {
    cfg.models.default = cfg.models.available[0];
  }
  if (!cfg.models.default) out.needs.push("default_model");
  out.default_model = cfg.models.default || null;
  saveGlobalConfig(cfg);

  // ---- runtime ------------------------------------------------------------
  const det = getProvider(cfg.runtime.provider).detect(cfg);
  out.runtime = det.available ? `${cfg.runtime.provider} ${det.version} (${det.path})` : `unavailable: ${det.error}`;
  if (!det.available) out.needs.push("runtime");
  return finish(out, flags.json);
}

function finish(out, json) {
  if (json) return JSON.stringify(out, null, 2);
  const L = ["## Qwen plugin setup", ""];
  L.push(`- config: ${out.config_file}`);
  L.push(`- gateway URL: ${out.gateway_url ?? "(not set)"}`);
  L.push(`- API key: ${out.key}`);
  L.push(`- models: ${out.models ? out.models.join(", ") || "(none reported)" : "(not discovered)"}`);
  L.push(`- default model: ${out.default_model ?? "(not set)"}`);
  if (out.runtime) L.push(`- runtime: ${out.runtime}`);
  if (out.steps.length) {
    L.push("", "Steps:");
    for (const s of out.steps) L.push(`- ${s}`);
  }
  L.push("");
  if (!out.needs.length) L.push("✅ Setup complete. Run /qwen:doctor to verify tool calling end-to-end.");
  else L.push(`NEEDS: ${out.needs.join(", ")}`);
  return L.join("\n");
}
