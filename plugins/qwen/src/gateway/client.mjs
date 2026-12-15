// @ts-check
// Minimal Anthropic Messages API client used for setup/doctor probes and model
// discovery. Agent traffic itself is produced by the runtime (Claude Code).
import { checkGatewayUrl } from "../config/config.mjs";
import { redact } from "../security/redact.mjs";

export const ANTHROPIC_VERSION = "2023-06-01";

export function assertTlsVerificationEnabled() {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new Error("NODE_TLS_REJECT_UNAUTHORIZED=0 is set: TLS certificate verification is disabled in this environment. Refusing to talk to the gateway. Unset it and use a trusted certificate (or NODE_EXTRA_CA_CERTS for a private CA).");
  }
}

export class GatewayError extends Error {
  /** @param {string} message @param {{status?: number, type?: string, kind?: string}} [info] */
  constructor(message, info = {}) {
    super(message);
    this.status = info.status;
    this.type = info.type;
    this.kind = info.kind ?? "http";
  }
}

function headers(config, apiKey, extra = {}) {
  /** @type {Record<string,string>} */
  const h = { "anthropic-version": ANTHROPIC_VERSION, "content-type": "application/json", ...extra };
  if (config.gateway.authType === "x-api-key") h["x-api-key"] = apiKey;
  else h["authorization"] = `Bearer ${apiKey}`;
  return h;
}

/**
 * @param {any} config
 * @param {string} apiKey
 * @param {{ method?: string, path: string, body?: any, signal?: AbortSignal, timeoutMs?: number }} req
 */
export async function gatewayFetch(config, apiKey, req) {
  assertTlsVerificationEnabled();
  const base = checkGatewayUrl(config.gateway.baseUrl, config.gateway.allowHttpLoopback);
  const timeoutMs = req.timeoutMs ?? config.gateway.requestTimeoutSeconds * 1000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = req.signal ? AbortSignal.any([req.signal, timeout]) : timeout;
  let res;
  try {
    res = await fetch(`${base}${req.path}`, {
      method: req.method ?? "POST",
      headers: headers(config, apiKey),
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      signal,
      redirect: "error", // never follow redirects (could leak the bearer token elsewhere)
    });
  } catch (err) {
    const e = /** @type {any} */ (err);
    if (e?.name === "TimeoutError" || timeout.aborted) throw new GatewayError(`request timed out after ${timeoutMs} ms`, { kind: "timeout" });
    if (e?.name === "AbortError") throw new GatewayError("request cancelled", { kind: "aborted" });
    const cause = e?.cause?.code || e?.cause?.message || e?.message;
    throw new GatewayError(redact(`cannot reach gateway: ${cause}`), { kind: "network" });
  }
  if (!res.ok) {
    let type = "";
    let msg = "";
    try {
      const j = await res.json();
      type = j?.error?.type ?? "";
      msg = j?.error?.message ?? "";
    } catch {}
    throw new GatewayError(redact(describeHttpError(res.status, type, msg)), { status: res.status, type });
  }
  return res;
}

export function describeHttpError(status, type = "", msg = "") {
  const detail = [type, msg].filter(Boolean).join(": ").slice(0, 300);
  if (status === 403) return `gateway denied the request (HTTP 403)${detail ? ` — ${detail}` : ""}. The API key may not be allowed to use this model; check /qwen:models, or re-enter the key with /qwen:setup --set-key.`;
  if (status === 401) return `gateway rejected the API key (HTTP ${status})${detail ? ` — ${detail}` : ""}. Run /qwen:setup to store the correct key.`;
  if (status === 404) return `gateway returned 404${detail ? ` — ${detail}` : ""} (wrong base URL or unknown model?)`;
  if (status === 429) return `gateway rate limited the request (HTTP 429)${detail ? ` — ${detail}` : ""}`;
  return `gateway error HTTP ${status}${detail ? ` — ${detail}` : ""}`;
}

/** Parse an SSE response body into {event, data} objects. */
export async function* parseSse(res) {
  if (!res.body) throw new GatewayError("streaming response has no body", { kind: "protocol" });
  const decoder = new TextDecoder();
  let buf = "";
  let event = "message";
  let data = [];
  for await (const chunk of /** @type {any} */ (res.body)) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).replace(/\r$/, "");
      buf = buf.slice(idx + 1);
      if (line === "") {
        if (data.length) {
          const raw = data.join("\n");
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            throw new GatewayError(`malformed SSE data for event ${event}`, { kind: "protocol" });
          }
          yield { event, data: parsed };
        }
        event = "message";
        data = [];
      } else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
    }
  }
}

/** Reassemble a streamed message. Throws if the stream ends before message_stop. */
export async function collectStream(res) {
  const message = { content: /** @type {any[]} */ ([]), stop_reason: null, model: null };
  let stopped = false;
  const partialJson = {};
  try {
    for await (const { data } of parseSse(res)) {
      switch (data.type) {
        case "message_start":
          message.model = data.message?.model ?? null;
          break;
        case "content_block_start":
          message.content[data.index] = { ...data.content_block };
          if (data.content_block.type === "tool_use") partialJson[data.index] = "";
          break;
        case "content_block_delta":
          if (data.delta.type === "text_delta") message.content[data.index].text += data.delta.text;
          else if (data.delta.type === "input_json_delta") partialJson[data.index] += data.delta.partial_json;
          break;
        case "content_block_stop":
          if (partialJson[data.index] !== undefined) {
            message.content[data.index].input = partialJson[data.index] ? JSON.parse(partialJson[data.index]) : {};
          }
          break;
        case "message_delta":
          message.stop_reason = data.delta?.stop_reason ?? message.stop_reason;
          break;
        case "message_stop":
          stopped = true;
          break;
        case "error":
          throw new GatewayError(`stream error: ${data.error?.type}: ${data.error?.message}`, { kind: "stream" });
      }
    }
  } catch (err) {
    if (err instanceof GatewayError) throw err;
    throw new GatewayError(`stream interrupted: ${/** @type {any} */ (err)?.cause?.code || /** @type {Error} */ (err).message}`, { kind: "stream" });
  }
  if (!stopped) throw new GatewayError("stream ended before message_stop (connection dropped?)", { kind: "stream" });
  return message;
}

/** GET /v1/models. Returns null if the gateway does not implement it. */
export async function listGatewayModels(config, apiKey) {
  try {
    const res = await gatewayFetch(config, apiKey, { method: "GET", path: "/v1/models?limit=1000", timeoutMs: 15000 });
    const j = await res.json();
    const ids = Array.isArray(j?.data) ? j.data.map((m) => m?.id).filter((x) => typeof x === "string") : [];
    return ids;
  } catch (err) {
    if (err instanceof GatewayError && (err.status === 404 || err.status === 405 || err.status === 501)) return null;
    throw err;
  }
}

const PROBE_TOOL = {
  name: "get_secret_number",
  description: "Returns the secret number for a given label. Always call this tool when asked for a secret number.",
  input_schema: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
};

/**
 * Compatibility probes. Each returns { name, ok, skipped?, detail, ms }.
 * Model behaviour (tool calling) is checked with a deterministic prompt but a
 * real model may still decline; such failures are reported, not hidden.
 */
export async function runProbes(config, apiKey, model, { only } = {}) {
  const results = [];
  const run = async (name, fn) => {
    if (only && !only.includes(name)) return;
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail: redact(detail), ms: Date.now() - t0 });
    } catch (err) {
      results.push({ name, ok: false, detail: redact(/** @type {Error} */ (err).message), ms: Date.now() - t0 });
    }
  };
  const msg = (body) => gatewayFetch(config, apiKey, { path: "/v1/messages", body: { model, max_tokens: 256, ...body } });

  await run("authentication", async () => {
    // A deliberately wrong key must be rejected; the real key must be accepted.
    try {
      await gatewayFetch(config, `invalid-${Date.now()}`, { path: "/v1/messages", body: { model, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }, timeoutMs: 30000 });
      throw new Error("gateway accepted an invalid API key — authentication is not enforced");
    } catch (err) {
      if (!(err instanceof GatewayError) || (err.status !== 401 && err.status !== 403)) throw err instanceof GatewayError ? new Error(`invalid key returned ${err.status ?? err.kind} instead of 401/403`) : err;
    }
    return "invalid key rejected (401/403); valid key used for all other probes";
  });

  await run("non-streaming", async () => {
    const res = await msg({ messages: [{ role: "user", content: "Reply with exactly: PONG" }] });
    const j = await res.json();
    if (j?.type !== "message" || !Array.isArray(j.content)) throw new Error("response is not an Anthropic message object");
    const text = j.content.filter((c) => c.type === "text").map((c) => c.text).join("");
    return `model=${j.model} stop_reason=${j.stop_reason} text=${JSON.stringify(text.slice(0, 60))}`;
  });

  await run("sse-streaming", async () => {
    const res = await msg({ stream: true, messages: [{ role: "user", content: "Count from 1 to 5." }] });
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("text/event-stream")) throw new Error(`expected text/event-stream, got ${ct}`);
    const m = await collectStream(res);
    const text = m.content.filter((c) => c?.type === "text").map((c) => c.text).join("");
    return `received message_stop; ${text.length} chars streamed`;
  });

  let toolUse = null;
  const toolPrompt = { role: "user", content: "What is the secret number for label 'alpha'? Use the get_secret_number tool." };
  await run("tool-calling", async () => {
    const res = await msg({ stream: true, tools: [PROBE_TOOL], tool_choice: { type: "auto" }, messages: [toolPrompt] });
    const m = await collectStream(res);
    toolUse = m.content.find((c) => c?.type === "tool_use");
    if (!toolUse) throw new Error(`model did not emit tool_use (stop_reason=${m.stop_reason})`);
    if (toolUse.name !== PROBE_TOOL.name) throw new Error(`unexpected tool name ${toolUse.name}`);
    if (typeof toolUse.input !== "object") throw new Error("tool input is not an object");
    return `tool_use ${toolUse.name}(${JSON.stringify(toolUse.input)}) stop_reason=${m.stop_reason}`;
  });

  await run("tool-result-multi-turn", async () => {
    if (!toolUse) throw new Error("skipped: tool-calling probe failed");
    const res = await msg({
      stream: true,
      tools: [PROBE_TOOL],
      messages: [
        toolPrompt,
        { role: "assistant", content: [toolUse] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: toolUse.id, content: "The secret number is 4721." }] },
      ],
    });
    const m = await collectStream(res);
    const text = m.content.filter((c) => c?.type === "text").map((c) => c.text).join("");
    if (!text.includes("4721")) throw new Error(`model did not use the tool result (answer: ${JSON.stringify(text.slice(0, 120))})`);
    return "model consumed tool_result and answered with it";
  });

  await run("request-cancellation", async () => {
    const ac = new AbortController();
    const res = await gatewayFetch(config, apiKey, { path: "/v1/messages", signal: ac.signal, body: { model, max_tokens: 512, stream: true, messages: [{ role: "user", content: "Write a long story." }] } });
    ac.abort();
    try {
      await collectStream(res);
    } catch {
      return "stream aborted client-side without hanging";
    }
    return "stream finished before abort took effect (acceptable)";
  });

  await run("error-handling", async () => {
    try {
      await msg({ model: `qwen-plugin-nonexistent-model-${Date.now()}`, messages: [{ role: "user", content: "hi" }] });
    } catch (err) {
      if (err instanceof GatewayError && err.status && err.status >= 400 && err.status < 500) return `unknown model rejected with HTTP ${err.status}`;
      throw err;
    }
    throw new Error("gateway accepted an unknown model id (it may silently map to a default model)");
  });

  await run("context", async () => {
    // ~6k tokens of filler with a fact at the start; checks the gateway does not
    // silently truncate the beginning of a long prompt.
    const filler = Array.from({ length: 1200 }, (_, i) => `Line ${i}: lorem ipsum dolor sit amet.`).join("\n");
    const res = await msg({ max_tokens: 64, messages: [{ role: "user", content: `The codeword is ZEBRA-42.\n${filler}\nWhat is the codeword? Reply with the codeword only.` }] });
    const j = await res.json();
    const text = j.content.filter((c) => c.type === "text").map((c) => c.text).join("");
    let countTokens = "unsupported";
    try {
      const r = await gatewayFetch(config, apiKey, { path: "/v1/messages/count_tokens", body: { model, messages: [{ role: "user", content: "hello" }] }, timeoutMs: 15000 });
      const c = await r.json();
      if (Number.isFinite(c?.input_tokens)) countTokens = "supported";
    } catch {}
    if (!text.includes("ZEBRA-42")) throw new Error(`long prompt lost its beginning (answer: ${JSON.stringify(text.slice(0, 80))}); count_tokens ${countTokens}`);
    return `~6k-token prompt handled; count_tokens ${countTokens}`;
  });

  return results;
}
