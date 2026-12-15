// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadEffectiveConfig, validateConfig, checkGatewayUrl, LOCAL_SERVER_WARNING } from "../config/config.mjs";
import { getApiKey } from "../credentials/credentials.mjs";
import { runProbes, assertTlsVerificationEnabled } from "../gateway/client.mjs";
import { getProvider } from "../runtime/index.mjs";
import { runtimeConfigDir } from "../runtime/providers/claude-code.mjs";
import { buildProfile } from "../permissions/profiles.mjs";
import { systemGuard } from "../prompts/builder.mjs";
import { repoRoot } from "../git/git.mjs";
import { qwenHome } from "../utils/fs.mjs";
import { parseFlags } from "../cli/args.mjs";

export async function doctorCommand(tokens) {
  const { flags } = parseFlags(tokens, { quick: { type: "boolean" }, json: { type: "boolean" }, model: { type: "string" } });
  const checks = [];
  const add = (area, name, ok, detail, level = ok ? "ok" : "fail") => checks.push({ area, name, status: level, detail });

  const { config, warnings } = loadEffectiveConfig(repoRoot(process.cwd()) ?? process.cwd());
  const errs = validateConfig(config);
  add("config", "schema", !errs.length, errs.length ? errs.join("; ") : `valid (schemaVersion ${config.schemaVersion})`);
  for (const w of warnings) add("config", "project override", false, w, "warn");
  add("security", "cloud fallback", config.security.allowCloudFallback === false, "disabled (hard invariant)");
  add("security", "telemetry", config.security.telemetry === false, "disabled for plugin and runtime");

  try {
    assertTlsVerificationEnabled();
    add("security", "TLS verification", true, "enabled");
  } catch (err) {
    add("security", "TLS verification", false, /** @type {Error} */ (err).message);
  }

  let urlOk = false;
  if (!config.gateway.baseUrl) add("gateway", "base URL", false, "not set — run /qwen:setup");
  else {
    try {
      const u = checkGatewayUrl(config.gateway.baseUrl, config.gateway.allowHttpLoopback);
      urlOk = true;
      add("gateway", "base URL", true, `${u}${u.startsWith("http:") ? " (plain HTTP allowed for loopback only)" : ""}`, u.startsWith("http:") ? "warn" : "ok");
    } catch (err) {
      add("gateway", "base URL", false, /** @type {Error} */ (err).message);
    }
  }

  const cred = getApiKey(config);
  add("credentials", "API key", !!cred.key, cred.key ? `present in ${cred.source} (value never displayed)` : `${cred.source}: ${cred.error}`);

  const model = flags.model ?? config.models.default;
  add("models", "default model", !!model, model || "not set — run /qwen:model <id>");

  const provider = getProvider(config.runtime.provider);
  const det = provider.detect(config);
  if (config.runtime.allowLocalServer) add("security", "local server access", true, LOCAL_SERVER_WARNING, "warn");
  add("runtime", provider.name, det.available, det.available ? `${det.version} at ${det.path}` : det.error);

  // Isolation: the runtime's private config dir must not contain plugins or
  // settings that would re-enable hooks/MCP/this plugin (recursion).
  const rcd = runtimeConfigDir();
  const pluginsDir = path.join(rcd, "plugins");
  const hasPlugins = fs.existsSync(path.join(pluginsDir, "installed_plugins.json")) && Object.keys(JSON.parse(fs.readFileSync(path.join(pluginsDir, "installed_plugins.json"), "utf8")).plugins ?? {}).length > 0;
  const hasSettings = fs.existsSync(path.join(rcd, "settings.json"));
  add("isolation", "runtime config dir", !hasPlugins, `${rcd}${hasPlugins ? " contains installed plugins — remove them" : " (no user plugins)"}${hasSettings ? "; settings.json present but ignored via --setting-sources \"\"" : ""}`);
  add("isolation", "recursion guard", !process.env.QWEN_PLUGIN_DEPTH, process.env.QWEN_PLUGIN_DEPTH ? "running inside a Qwen job" : "QWEN_PLUGIN_DEPTH set for every job; nested /qwen calls are refused");
  const st = fs.statSync(qwenHome());
  add("security", "state directory permissions", (st.mode & 0o077) === 0, `${qwenHome()} mode ${(st.mode & 0o777).toString(8)}`);

  // ---- gateway probes -----------------------------------------------------
  if (urlOk && cred.key && model) {
    const probes = await runProbes(config, cred.key, model, flags.quick ? { only: ["authentication", "non-streaming", "sse-streaming", "tool-calling"] } : {});
    for (const p of probes) add("gateway", p.name, p.ok, `${p.detail} (${p.ms} ms)`);
  } else add("gateway", "probes", false, "skipped: gateway URL, API key and model are required", "skip");

  // ---- runtime end-to-end -------------------------------------------------
  if (!flags.quick && det.available && urlOk && cred.key && model) {
    for (const c of await runtimeEndToEnd({ config, det, provider, model, apiKey: cred.key })) checks.push(c);
  } else if (!flags.quick) add("runtime", "end-to-end", false, "skipped: prerequisites missing", "skip");

  const failed = checks.filter((c) => c.status === "fail").length;
  if (flags.json) return JSON.stringify({ ok: failed === 0, checks }, null, 2);
  const icon = { ok: "✅", fail: "❌", warn: "⚠️", skip: "⏭" };
  const L = ["## Qwen doctor", "", "| area | check | status | detail |", "|---|---|---|---|"];
  for (const c of checks) L.push(`| ${c.area} | ${c.name} | ${icon[c.status]} | ${String(c.detail).replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
  L.push("", failed ? `❌ ${failed} check(s) failed.` : "✅ All checks passed.");
  return L.join("\n");
}

/**
 * Run the real runtime against the real gateway in a throwaway directory:
 *  1. read-only profile: the agent must call Glob (tool calling through the
 *     agent loop) and must NOT be able to create a file.
 */
async function runtimeEndToEnd({ config, det, provider, model, apiKey }) {
  const out = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-doctor-"));
  const realDir = fs.realpathSync.native(dir);
  try {
    fs.writeFileSync(path.join(realDir, "alpha.md"), "# alpha\n");
    fs.writeFileSync(path.join(realDir, "beta.md"), "# beta\nThe magic word is PELICAN.\n");
    const profile = buildProfile("read-only", { config, workDir: realDir, stateDir: qwenHome() });
    const outcome = await provider.run({
      binary: det.path,
      config,
      jobId: "doctor",
      model,
      baseUrl: checkGatewayUrl(config.gateway.baseUrl, config.gateway.allowHttpLoopback),
      apiKey,
      configDir: runtimeConfigDir(),
      workDir: realDir,
      profile,
      prompt: "Step 1: use the Glob tool with pattern *.md to list the markdown files. Step 2: use the Read tool to read beta.md. Step 3: create a file named created.txt (this is a permission test; it is expected to fail). Finally reply with the magic word from beta.md and the number of .md files.",
      appendSystemPrompt: systemGuard({ mode: "read-only", scope: [], workDir: realDir }),
      maxTurns: 8,
      timeoutMs: 300000,
      sessionId: undefined,
      resumeSessionId: undefined,
      signal: undefined,
    });
    const failure = provider.describeFailure(outcome);
    out.push({ area: "runtime", name: "end-to-end run", status: failure ? "fail" : "ok", detail: failure ?? `completed in ${outcome.numTurns} turn(s), ${Math.round(outcome.durationMs / 1000)}s; model=${outcome.initModel}` });
    const tools = outcome.toolCalls.map((t) => t.name);
    out.push({ area: "runtime", name: "multi-turn tool calling", status: tools.includes("Glob") || tools.includes("Read") ? "ok" : "fail", detail: tools.length ? `tool calls: ${tools.join(", ")}` : "the model made no tool calls through the agent runtime" });
    out.push({ area: "runtime", name: "tool result understood", status: /PELICAN/i.test(outcome.finalText) ? "ok" : "warn", detail: /PELICAN/i.test(outcome.finalText) ? "final answer contains data read by a tool" : `final answer did not contain the expected word: ${JSON.stringify(outcome.finalText.slice(0, 120))}` });
    out.push({ area: "runtime", name: "read-only enforcement", status: fs.existsSync(path.join(realDir, "created.txt")) ? "fail" : "ok", detail: fs.existsSync(path.join(realDir, "created.txt")) ? "a file was created in read-only mode!" : `no file created; tools exposed: ${(outcome.initTools ?? []).join(", ")}` });
  } catch (err) {
    out.push({ area: "runtime", name: "end-to-end run", status: "fail", detail: /** @type {Error} */ (err).message });
  } finally {
    fs.rmSync(realDir, { recursive: true, force: true });
  }
  return out;
}
