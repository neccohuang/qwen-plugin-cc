// @ts-check
// Runtime provider: a separate, isolated Claude Code headless process
// (`claude -p --output-format stream-json`) whose model traffic goes ONLY to
// the user's gateway.
//
// Isolation (all verified against Claude Code 2.1.347, see docs/ARCHITECTURE.md):
//  - env is built from an allow-list; the parent's ANTHROPIC_*, CLAUDE_CODE_*
//    session variables, OAuth tokens, cloud-provider settings are NOT inherited
//  - CLAUDE_CONFIG_DIR points at a plugin-owned directory: the user's
//    ~/.claude settings, credentials, plugins (incl. this one) are not loaded
//  - --restricted: file tools confined to the working directory, user/project
//    settings ignored, bypassPermissions refused
//  - --setting-sources "" --strict-mcp-config --disable-slash-commands
//  - --tools / --allowedTools / --disallowedTools + --permission-prompts none:
//    anything not explicitly allowed is denied automatically
//  - CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1: the gateway token is not visible to
//    commands the agent runs
//  - sandbox settings via --settings: Bash has no network and can only write
//    inside the working directory
//  - QWEN_PLUGIN_DEPTH=1 blocks recursive delegation
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { redact } from "../../security/redact.mjs";
import { qwenHome, ensurePrivateDir } from "../../utils/fs.mjs";
import { isServerCommand } from "../../config/config.mjs";
import { terminateTree, terminateIdentities, descendantIdentities } from "../../jobs/process.mjs";

export const MIN_CLAUDE_VERSION = "2.1.259";

const PASSTHROUGH_ENV = ["HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM",
  // corporate network / private CA support for reaching the gateway
  "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"];

export function compareVersions(a, b) {
  const pa = String(a).split(".").map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  }
  return 0;
}

function resolveBinary(config) {
  if (config.runtime.claudePath) {
    if (!path.isAbsolute(config.runtime.claudePath)) throw new Error("runtime.claudePath must be an absolute path");
    return config.runtime.claudePath;
  }
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue; // never resolve from relative PATH entries (e.g. ".")
    const p = path.join(dir, "claude");
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch {}
  }
  return null;
}

export function detect(config) {
  const bin = resolveBinary(config);
  if (!bin) return { available: false, error: "claude CLI not found on PATH (set runtime.claudePath)" };
  const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 20000, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  const m = (r.stdout || "").match(/(\d+\.\d+\.\d+)/);
  if (r.status !== 0 || !m) return { available: false, path: bin, error: `cannot determine claude version: ${(r.stderr || "").trim().slice(0, 200)}` };
  const version = m[1];
  const ok = compareVersions(version, MIN_CLAUDE_VERSION) >= 0;
  return { available: ok, path: bin, version, error: ok ? undefined : `Claude Code ${version} is too old; ${MIN_CLAUDE_VERSION}+ is required (--restricted, --permission-prompts)` };
}

export function runtimeConfigDir() {
  return ensurePrivateDir(path.join(qwenHome(), "runtime", "claude-config"));
}

/**
 * Build argv + env. Pure function (no I/O) so it can be unit tested.
 * The prompt is sent on stdin, never on the command line.
 */
export function buildInvocation(spec) {
  const { config, model, profile, maxTurns, sessionId, resumeSessionId, appendSystemPrompt, apiKey, jobId } = spec;
  /** @type {Record<string,string>} */
  const env = {};
  for (const k of PASSTHROUGH_ENV) if (process.env[k] !== undefined) env[k] = /** @type {string} */ (process.env[k]);
  Object.assign(env, {
    CLAUDE_CONFIG_DIR: spec.configDir,
    ANTHROPIC_BASE_URL: spec.baseUrl,
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_DEFAULT_FABLE_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
    // Fail within seconds, not minutes, when the gateway is down or rejects the key.
    CLAUDE_CODE_MAX_RETRIES: String(config.gateway.maxRetries),
    API_TIMEOUT_MS: String(config.gateway.requestTimeoutSeconds * 1000),
    QWEN_PLUGIN_DEPTH: "1",
    QWEN_PLUGIN_JOB_ID: jobId,
  });
  Object.assign(env, profile.env ?? {});
  if (config.gateway.disableExperimentalBetas) env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = "1";
  // Exactly one credential, for the gateway only. No ANTHROPIC_API_KEY when
  // using bearer auth so nothing can be sent as x-api-key to anyone.
  if (config.gateway.authType === "x-api-key") env.ANTHROPIC_API_KEY = apiKey;
  else env.ANTHROPIC_AUTH_TOKEN = apiKey;

  const args = [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--model", model,
    "--restricted",
    "--setting-sources", "",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--permission-prompts", "none",
    "--tools", (profile.builtinTools ?? profile.tools).join(","),
    "--allowedTools", ...profile.allowedTools,
    "--disallowedTools", ...profile.disallowedTools,
    "--max-turns", String(maxTurns),
  ];
  if (Object.keys(profile.settings).length) args.push("--settings", JSON.stringify(profile.settings));
  if (profile.mcpServers) args.push("--mcp-config", JSON.stringify({ mcpServers: profile.mcpServers }));
  if (spec.effort) args.push("--effort", spec.effort);
  if (appendSystemPrompt) args.push("--append-system-prompt", appendSystemPrompt);
  args.push("--autocompact", String(config.runtime.autocompactTokens || DEFAULT_AUTOCOMPACT_TOKENS));
  if (resumeSessionId) args.push("--resume", resumeSessionId);
  else if (sessionId) args.push("--session-id", sessionId);
  return { args, env };
}

// Anchored to the start of a command segment so "cat jest.config.js" is not a test run.
const TEST_CMD_RE = /(?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*(?:npm (?:run )?test|pnpm (?:run )?test|yarn (?:run )?test|(?:npx )?(?:jest|vitest)|(?:python3? -m )?pytest|go test|cargo test|make test|node --test|phpunit|rspec|mvn test|gradle test|dotnet test)(?::[\w:-]+)?(?=$|[\s;&|)])/;

// Help/version/listing invocations print text but run no test.
const NOT_A_RUN_RE = /\s(?:--help|-h|--version|--listTests|--list-tests|--collect-only|--co)(?=\s|$)/;

export function isTestCommand(cmd) {
  const c = String(cmd || "");
  return TEST_CMD_RE.test(c) && !NOT_A_RUN_RE.test(c);
}

/** "npm test | tail" or "npm test || true": exit 0 says nothing about the tests. */
export function hidesExitStatus(cmd) {
  const m = String(cmd).match(TEST_CMD_RE);
  return !!m && /[;|\n]|(?<![&>])&(?![&>])/.test(String(cmd).slice((m.index ?? 0) + m[0].length));
}

/** Best-effort extraction of pass/fail counts from common test runners' output. */
export function parseTestCounts(output) {
  const text = String(output || "");
  let passed = null;
  let failed = null;
  const take = (re) => {
    const m = text.match(re);
    return m ? Number(m[1]) : null;
  };
  // node --test (TAP summary, or the spec reporter's "ℹ pass N")
  passed ??= take(/^(?:#|ℹ) pass (\d+)/m);
  failed ??= take(/^(?:#|ℹ) fail (\d+)/m);
  // jest / vitest
  if (passed === null) passed = take(/Tests:?\s+(?:.*?(?:,\s*))?(\d+) passed/);
  if (failed === null) failed = take(/Tests:?\s+(\d+) failed/);
  // pytest
  if (passed === null) passed = take(/(\d+) passed/);
  if (failed === null) failed = take(/(\d+) failed/);
  // cargo
  if (passed === null) passed = take(/test result: \w+\. (\d+) passed/);
  if (failed === null) failed = take(/test result: \w+\. \d+ passed; (\d+) failed/);
  return { passed, failed };
}

/** Tokens of the conversation sent with a request. */
function contextSize(/** @type {any} */ u) {
  return (u?.input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0);
}

/** The last responses were all cut off at the token limit with (almost) nothing in them. */
export function outOfSpace(/** @type {any[]} */ responses) {
  const last = responses.slice(-MAX_EMPTY_CUTOFFS);
  return last.length === MAX_EMPTY_CUTOFFS && last.every((r) => r.stop_reason === "max_tokens" && r.text_chars + r.tool_input_chars < 200);
}

function toolResultText(block) {
  if (typeof block.content === "string") return block.content;
  if (Array.isArray(block.content)) return block.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
  return "";
}

/**
 * After its answer the runtime waits for background commands, so that it can
 * react to their output. A server never ends, so it is not waited for.
 */
const SERVER_GRACE_MS = 1000;
const BACKGROUND_WAIT_MS = 120000;

/**
 * Claude Code assumes a very large window for models it does not know, and
 * gateways often declare the wrong size, so it would compact too late or never.
 */
const DEFAULT_AUTOCOMPACT_TOKENS = 160000;

/** This many cut-off responses in a row without content: retrying cannot help. */
const MAX_EMPTY_CUTOFFS = 3;

/** How often a long model response is reported as progress. */
const PROGRESS_INTERVAL_MS = 10000;

/**
 * Follows the partial-message stream. Only sizes, stop reasons and token counts
 * are kept: hidden reasoning and partial tool input are never stored.
 * @param {(e: any) => void} emit
 */
export function createResponseTracker(emit, now = Date.now) {
  /** @type {any} */
  let cur = null;
  let lastEmit = 0;
  const responses = [];
  function finish() {
    if (!cur) return;
    const { started, ...rest } = cur;
    const rec = { ...rest, seconds: Math.round((now() - started) / 1000) };
    responses.push(rec);
    emit({ type: "model_response", ...rec });
    cur = null;
  }
  return {
    responses,
    /** @param {any} ev raw Messages API stream event */
    handle(ev) {
      if (ev?.type === "message_start") {
        finish();
        cur = { started: now(), thinking_chars: 0, text_chars: 0, tool_input_chars: 0, stop_reason: null, output_tokens: null, context_tokens: contextSize(ev.message?.usage) };
        lastEmit = now();
        return;
      }
      if (!cur) return;
      const d = ev?.delta;
      if (ev?.type === "content_block_delta" && d) {
        let phase = null;
        if (d.type === "thinking_delta") { cur.thinking_chars += d.thinking?.length ?? 0; phase = "thinking"; }
        else if (d.type === "text_delta") { cur.text_chars += d.text?.length ?? 0; phase = "answering"; }
        else if (d.type === "input_json_delta") { cur.tool_input_chars += d.partial_json?.length ?? 0; phase = "writing tool input"; }
        if (phase && now() - lastEmit >= PROGRESS_INTERVAL_MS) {
          lastEmit = now();
          emit({ type: "progress", phase, seconds: Math.round((now() - cur.started) / 1000), thinking_chars: cur.thinking_chars, text_chars: cur.text_chars, tool_input_chars: cur.tool_input_chars });
        }
      } else if (ev?.type === "message_delta") {
        cur.stop_reason = d?.stop_reason ?? cur.stop_reason;
        cur.output_tokens = ev.usage?.output_tokens ?? cur.output_tokens;
        cur.context_tokens = Math.max(cur.context_tokens, contextSize(ev.usage));
      } else if (ev?.type === "message_stop") {
        finish();
      }
    },
    /** Also called at exit: a response cut off mid-stream has no message_stop. */
    finish,
  };
}

/**
 * Spawn the runtime and stream-parse its output.
 * @returns {Promise<any>} outcome
 */
export function run(spec) {
  const { args, env } = buildInvocation(spec);
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(spec.binary, args, { cwd: spec.workDir, env, stdio: ["pipe", "pipe", "pipe"] });
    const outcome = {
      sessionId: spec.resumeSessionId || spec.sessionId || null,
      initModel: null,
      initTools: null,
      finalText: "",
      isError: false,
      subtype: null,
      apiErrorStatus: null,
      numTurns: 0,
      permissionDenials: [],
      toolCalls: [],
      testRuns: [],
      exitCode: null,
      signal: null,
      terminated: null,
      stderrTail: "",
      durationMs: 0,
      resultSeen: false,
      assistantTurns: 0,
      apiRetries: 0,
      filesTouched: [],
      blockedDomains: [],
      editedAfterLastTest: false,
      responses: [],
    };
    const seenIds = new Set();
    const deniedCalls = [];
    let lastText = "";
    const tracker = createResponseTracker((e) => spec.onEvent?.(e));
    outcome.responses = tracker.responses;
    const pending = new Map();
    let buf = "";
    /** @type {Promise<any> | null} */
    let termination = null;
    /** @type {import("../../jobs/process.mjs").Identity[]} */
    let leftovers = [];
    /** @type {string[]} */
    const backgroundCommands = [];
    /** @type {NodeJS.Timeout | null} */
    let endTimer = null;

    const terminate = (reason) => {
      if (outcome.terminated) return;
      outcome.terminated = reason;
      if (child.pid) termination = terminateTree(child.pid);
    };

    const timeout = setTimeout(() => terminate("timeout"), spec.timeoutMs);
    spec.signal?.addEventListener("abort", () => terminate("cancelled"), { once: true });
    if (spec.signal?.aborted) terminate("cancelled"); // an earlier abort fires no event

    const handle = (msg) => {
      if (endTimer) clearTimeout(endTimer); // the runtime is working again
      endTimer = null;
      if (msg.type === "system" && msg.subtype === "init") {
        outcome.sessionId = msg.session_id ?? outcome.sessionId;
        outcome.initModel = msg.model;
        outcome.initTools = msg.tools;
        spec.onEvent?.({ type: "init", session_id: msg.session_id, model: msg.model, tools: msg.tools, permissionMode: msg.permissionMode, apiKeySource: msg.apiKeySource });
        // Defence in depth: refuse to continue if the runtime reports a model
        // other than the one requested, or tools beyond the profile.
        const extra = (msg.tools || []).filter((t) => !spec.profile.tools.includes(t));
        if (msg.model && msg.model !== spec.model) {
          outcome.isolationError = `runtime reported model ${msg.model}, expected ${spec.model}`;
          terminate("isolation");
        } else if ((spec.profile.requiredTools ?? []).some((/** @type {string} */ t) => !(msg.tools ?? []).includes(t))) {
          outcome.isolationError = "the web tools did not start";
          terminate("isolation");
        } else if (extra.length) {
          outcome.isolationError = `runtime exposed unexpected tools: ${extra.join(", ")}`;
          terminate("isolation");
        }
        return;
      }
      if (msg.type === "stream_event") {
        if (!msg.parent_tool_use_id) {
          tracker.handle(msg.event);
          if (msg.event?.type === "message_stop") {
            tracker.finish();
            if (outOfSpace(tracker.responses)) terminate("out_of_space");
          }
        }
        return;
      }
      if (msg.type === "system" && msg.subtype === "api_retry") {
        outcome.apiRetries++;
        spec.onEvent?.({ type: "api_retry", attempt: msg.attempt, max_retries: msg.max_retries, error_status: msg.error_status });
        return;
      }
      if (msg.type === "assistant" && msg.message) {
        // One model response arrives as several messages (one per content
        // block) that share an id; it is one turn.
        if (!msg.parent_tool_use_id && !(msg.message.id && seenIds.has(msg.message.id))) {
          if (msg.message.id) seenIds.add(msg.message.id);
          outcome.assistantTurns++;
        }
        if (outcome.assistantTurns > spec.maxTurns + 2) terminate("max_turns");
        for (const block of msg.message.content || []) {
          if (block.type === "text" && block.text?.trim() && !msg.parent_tool_use_id) lastText = block.text;
          if (block.type === "text" && block.text) spec.onEvent?.({ type: "text", text: block.text.slice(0, 2000) });
          if (block.type === "tool_use") {
            const call = { id: block.id, name: block.name, input: summarizeInput(block.name, block.input) };
            pending.set(block.id, { ...call, rawCommand: block.name === "Bash" ? String(block.input?.command ?? "") : null, background: block.name === "Bash" && !!block.input?.run_in_background, filePath: ["Write", "Edit"].includes(block.name) ? block.input?.file_path : null });
            spec.onEvent?.({ type: "tool_use", ...call });
          }
        }
        return;
      }
      if (msg.type === "user" && msg.message && Array.isArray(msg.message.content)) {
        for (const block of msg.message.content) {
          if (block.type !== "tool_result") continue;
          const call = pending.get(block.tool_use_id);
          pending.delete(block.tool_use_id);
          const text = toolResultText(block);
          const isError = !!block.is_error;
          if (call?.name === "Bash") {
            for (const m of text.matchAll(/^deny network-outbound ([a-z0-9.-]+):\d+/gim)) if (!outcome.blockedDomains.includes(m[1]) && outcome.blockedDomains.length < 10) outcome.blockedDomains.push(m[1]);
          }
          const rec = { name: call?.name ?? "?", input: call?.input, is_error: isError, output: text.slice(-1500) };
          const denied = isError && /Permission .*denied|requires approval/i.test(text);
          if (denied) deniedCalls.push({ tool: rec.name, input: rec.input });
          if (!isError && call?.filePath && !outcome.filesTouched.includes(call.filePath)) outcome.filesTouched.push(call.filePath);
          outcome.toolCalls.push(rec);
          spec.onEvent?.({ type: "tool_result", name: rec.name, is_error: isError, output: text.slice(-600) });
          if (!isError && call?.filePath && outcome.testRuns.length) outcome.editedAfterLastTest = true;
          // A long command may be moved to the background: no result yet.
          const background = call?.background || /^Command (?:running|was moved).*background/i.test(text);
          if (background && !isError && call?.rawCommand) backgroundCommands.push(call.rawCommand);
          if (call?.rawCommand && isTestCommand(call.rawCommand)) {
            if (!denied) outcome.editedAfterLastTest = false;
            const counts = parseTestCounts(text);
            const exit = (text.match(/Exit code (\d+)/) || [])[1];
            // We stopped the run: a killed test is not a failing test.
            const interrupted = !!outcome.terminated && !denied;
            outcome.testRuns.push({ command: call.rawCommand.slice(0, 300), denied, interrupted: interrupted || (background && !denied), exit_code: denied || interrupted ? null : exit ? Number(exit) : isError ? 1 : background || hidesExitStatus(call.rawCommand) ? null : 0, ...(background ? { passed: null, failed: null } : counts), output_tail: text.slice(-800) });
          }
        }
        return;
      }
      if (msg.type === "result") {
        outcome.resultSeen = true;
        // Background commands (a dev server, a watcher) must not outlive the job.
        // Captured while the runtime is alive: later they have no parent to find them by.
        if (child.pid) leftovers = descendantIdentities(child.pid);
        if (backgroundCommands.length) {
          endTimer = setTimeout(() => {
            outcome.endedAfterResult = true;
            if (child.pid) termination = terminateTree(child.pid);
          }, backgroundCommands.every(isServerCommand) ? SERVER_GRACE_MS : BACKGROUND_WAIT_MS);
        }
        outcome.isError = !!msg.is_error;
        outcome.subtype = msg.subtype ?? null;
        outcome.apiErrorStatus = msg.api_error_status ?? null;
        outcome.numTurns = msg.num_turns ?? 0;
        outcome.finalText = typeof msg.result === "string" ? msg.result : "";
        outcome.sessionId = msg.session_id ?? outcome.sessionId;
        outcome.permissionDenials = (msg.permission_denials || []).map((d) => ({ tool: d.tool_name, input: summarizeInput(d.tool_name, d.tool_input) }));
        outcome.terminalReason = msg.terminal_reason ?? null;
        spec.onEvent?.({ type: "result", is_error: outcome.isError, subtype: outcome.subtype, num_turns: outcome.numTurns, api_error_status: outcome.apiErrorStatus });
      }
    };

    const handleLine = (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        spec.onEvent?.({ type: "parse_error", bytes: line.length });
        return;
      }
      try {
        handle(msg);
      } catch (err) {
        spec.onEvent?.({ type: "handler_error", message_type: msg?.type, error: /** @type {Error} */ (err).message });
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        handleLine(line);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      const clean = redact(chunk);
      spec.onStderr?.(clean);
      outcome.stderrTail = (outcome.stderrTail + clean).slice(-4000);
    });
    child.on("error", (err) => {
      outcome.spawnError = err.message;
    });
    child.on("close", (code, signal) => {
      clearTimeout(timeout);
      if (buf.trim()) handleLine(buf.trim());
      // After the last line: a final `result` may just have started the timer.
      if (endTimer) clearTimeout(endTimer);
      if (!outcome.terminated) tracker.finish();
      // Calls that never got a result: a test among them has no known outcome.
      for (const call of pending.values()) {
        if (call.rawCommand && isTestCommand(call.rawCommand)) outcome.testRuns.push({ command: call.rawCommand.slice(0, 300), denied: false, interrupted: true, exit_code: null, passed: null, failed: null, output_tail: "" });
      }
      if (!outcome.resultSeen) {
        // Stopped before the runtime reported totals: use what was observed.
        outcome.numTurns = outcome.assistantTurns;
        outcome.permissionDenials = deniedCalls;
        outcome.finalText = lastText;
      }
      outcome.exitCode = code;
      outcome.signal = signal;
      outcome.durationMs = Date.now() - started;
      // Commands that ignored SIGTERM may outlive the runtime; wait until they are gone.
      Promise.resolve(termination ?? terminateIdentities(leftovers, 3000)).then(() => resolve(outcome));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(spec.prompt);
  });
}

function summarizeInput(name, input) {
  if (!input || typeof input !== "object") return input;
  if (name === "Bash") return { command: String(input.command ?? "").slice(0, 500) };
  if (name === "Write") return { file_path: input.file_path, bytes: String(input.content ?? "").length };
  if (name === "Edit") return { file_path: input.file_path };
  if (name === "Read") return { file_path: input.file_path };
  return JSON.parse(JSON.stringify(input, (k, v) => (typeof v === "string" && v.length > 300 ? v.slice(0, 300) + "…" : v)));
}

/** Translate a runtime outcome into a human-readable error (no "please /login" confusion). */
export function describeFailure(outcome) {
  if (outcome.spawnError) return `could not start Claude Code runtime: ${outcome.spawnError}`;
  if (outcome.isolationError) return `isolation check failed, run aborted: ${outcome.isolationError}`;
  if (outcome.terminated === "timeout") return "timed out";
  if (outcome.terminated === "cancelled") return "cancelled";
  if (outcome.terminated === "out_of_space") {
    const n = outcome.responses?.at(-1)?.context_tokens;
    return `the model had no room left to answer: its last ${MAX_EMPTY_CUTOFFS} responses were cut off at the token limit${n ? ` (the conversation is ${n} tokens long)` : ""}. Split the task into smaller ones. If this happens often, set runtime.autocompactTokens well below the real context size of the model.`;
  }
  if (outcome.terminated === "max_turns" || outcome.subtype === "error_max_turns") return "stopped: maximum number of turns reached";
  if (outcome.apiErrorStatus === 403) return "gateway denied the request (HTTP 403). The API key may not be allowed to use this model; check /qwen:models, or re-enter the key with /qwen:setup --set-key.";
  if (outcome.apiErrorStatus === 401) return `gateway rejected the API key (HTTP ${outcome.apiErrorStatus}). Run /qwen:setup to store the correct key.`;
  if (outcome.apiErrorStatus) return `gateway returned HTTP ${outcome.apiErrorStatus}: ${outcome.finalText.slice(0, 300)}`;
  if (outcome.isError) return redact(outcome.finalText || outcome.subtype || "runtime reported an error").slice(0, 500);
  if (!outcome.resultSeen) return `runtime exited (code ${outcome.exitCode}${outcome.signal ? `, signal ${outcome.signal}` : ""}) without a result. stderr: ${outcome.stderrTail.slice(-400)}`;
  if (!outcome.endedAfterResult && (outcome.exitCode || outcome.signal)) return `runtime exited abnormally after its result (code ${outcome.exitCode}${outcome.signal ? `, signal ${outcome.signal}` : ""})`;
  if (!String(outcome.finalText ?? "").trim()) {
    const last = outcome.responses?.at(-1);
    const detail = last ? ` Its last response was ${last.thinking_chars} characters of hidden reasoning (${last.stop_reason ? `stop_reason ${last.stop_reason}` : "cut off by the gateway"}, ${last.output_tokens ?? "?"} output tokens).` : "";
    return `the agent ended without any visible answer, so the task cannot be considered done.${detail} Try a smaller task (1-3 files), a lower --effort, or /qwen:resume.`;
  }
  return null;
}

export const claudeCodeProvider = { name: "claude-code", detect, run, describeFailure, buildInvocation };
