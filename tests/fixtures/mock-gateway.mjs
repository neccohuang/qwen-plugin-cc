#!/usr/bin/env node
// Mock Anthropic-compatible gateway used by tests and manual experiments.
// It never forwards anything anywhere: every response is generated locally.
//
// Behaviour is driven by a "scenario":
//   steps: array of steps for requests that carry `tools` (the agent loop).
//          Step index = number of assistant messages already in the request.
//          A step is { text } (final answer) or { tool, input } (tool_use)
//          A step may also have `thinking` (hidden reasoning before it, or alone).
//          or { tools: [{ tool, input }, ...] } (parallel tool_use).
//          `text` may also be a function (json) => string (programmatic use only),
//          e.g. to echo the tool_result the client sent back.
//   plainText: string or (json) => string, the answer for requests without tools.
// Options: { disableModels: true } makes GET /v1/models answer 404 (gateways
// that do not implement model listing).
//   mode:  "normal" | "sse-drop" (cut the stream mid-way) | "slow" (delay) |
//          "500" (always fail) | "no-tools" (ignore tools, answer text)
import http from "node:http";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

function sseWrite(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function countAssistantTurns(messages) {
  return (messages || []).filter((m) => m.role === "assistant").length;
}

function lastToolResults(messages) {
  const list = messages || [];
  const last = list[list.length - 1];
  if (!last || !Array.isArray(last.content)) return [];
  return last.content.filter((b) => b && b.type === "tool_result");
}

function buildContent(step, json) {
  if (step?.thinking !== undefined) return [{ type: "thinking", thinking: step.thinking, signature: "" }, ...(step.text || step.tool || step.tools ? buildContent({ ...step, thinking: undefined }, json) : [])];
  if (!step) return [{ type: "text", text: "MOCK_DONE" }];
  if (typeof step.text === "function") return [{ type: "text", text: String(step.text(json)) }];
  if (step.text !== undefined) return [{ type: "text", text: step.text }];
  const calls = step.tools || [{ tool: step.tool, input: step.input }];
  return calls.map((c) => ({
    type: "tool_use",
    id: `toolu_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
    name: c.tool,
    input: c.input || {},
  }));
}

export async function startMockGateway(options = {}) {
  const apiKey = options.apiKey ?? "test-key";
  const models = options.models ?? ["qwen4:35b-a3b"];
  const scenario = { mode: "normal", steps: [], ...(options.scenario || {}) };
  const requests = [];
  const logFile = options.logFile;
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => handle(req, res, body).catch((err) => {
      try {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: String(err) } }));
      } catch {}
    }));
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });

  function record(entry) {
    requests.push(entry);
    if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
  }

  function authOk(req) {
    const auth = req.headers["authorization"] || "";
    const xKey = req.headers["x-api-key"] || "";
    return auth === `Bearer ${apiKey}` || xKey === apiKey;
  }

  async function handle(req, res, body) {
    const url = new URL(req.url, "http://localhost");
    let json = null;
    try { json = body ? JSON.parse(body) : null; } catch {}
    const entry = {
      method: req.method,
      path: url.pathname,
      authorization: req.headers["authorization"] ? (authOk(req) ? "valid" : "invalid") : "absent",
      xApiKey: req.headers["x-api-key"] ? (authOk(req) ? "valid" : "invalid") : "absent",
      anthropicVersion: req.headers["anthropic-version"] || null,
      userAgent: req.headers["user-agent"] || null,
      model: json?.model ?? null,
      stream: json?.stream ?? false,
      params: json ? { max_tokens: json.max_tokens, thinking: json.thinking, output_config: json.output_config, temperature: json.temperature, stop_sequences: json.stop_sequences } : null,
      toolNames: Array.isArray(json?.tools) ? json.tools.map((t) => t.name) : [],
      assistantTurns: countAssistantTurns(json?.messages),
      toolResults: lastToolResults(json?.messages).map((r) => ({
        is_error: !!r.is_error,
        text: (Array.isArray(r.content) ? r.content.map((c) => c.text || "").join("") : String(r.content ?? "")).slice(0, 2000),
      })),
      system: typeof json?.system === "string" ? json.system.slice(0, 200) : Array.isArray(json?.system) ? json.system.map((s) => s.text || "").join("\n").slice(0, 200) : null,
      messageRoles: (json?.messages || []).map((m) => m.role),
      allUserText: (json?.messages || []).filter((m) => m.role === "user").map((m) => (typeof m.content === "string" ? m.content : m.content.filter((b) => b.type === "text").map((b) => b.text).join("\n"))).join("\n"),
      lastUserText: (() => {
        const msgs = json?.messages || [];
        const last = msgs[msgs.length - 1];
        if (!last) return null;
        if (typeof last.content === "string") return last.content.slice(0, 200000);
        return last.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").slice(0, 200000);
      })(),
    };
    record(entry);

    if (!authOk(req)) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/models" && !options.disableModels) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        data: models.map((id) => ({ type: "model", id, display_name: id, created_at: "2026-01-01T00:00:00Z" })),
        has_more: false, first_id: models[0] ?? null, last_id: models[models.length - 1] ?? null,
      }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/messages/count_tokens") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: Math.ceil(body.length / 4) }));
      return;
    }

    if (req.method !== "POST" || url.pathname !== "/v1/messages") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "not found" } }));
      return;
    }

    if (scenario.mode === "500" || (scenario.nonStreamFails && !json?.stream)) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "mock failure" } }));
      return;
    }
    if (json?.model && !models.includes(json.model)) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: `model ${json.model} not found` } }));
      return;
    }
    if (scenario.mode === "slow") {
      await new Promise((r) => setTimeout(r, scenario.delayMs ?? 60000).unref());
    }

    const isAgentLoop = Array.isArray(json?.tools) && json.tools.length > 0 && scenario.mode !== "no-tools";
    let content;
    let step;
    if (isAgentLoop) {
      const idx = countAssistantTurns(json.messages);
      step = (scenario.stepsFor?.(json) ?? scenario.steps)[idx];
      content = buildContent(step, json);
    } else if (typeof scenario.plainText === "function") {
      content = [{ type: "text", text: scenario.plainText(json) }];
    } else {
      content = [{ type: "text", text: scenario.plainText ?? "MOCK_TEXT" }];
    }
    const stopReason = step?.stop ?? (content.some((c) => c.type === "tool_use") ? "tool_use" : "end_turn");
    const message = {
      id: `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
      type: "message",
      role: "assistant",
      model: json?.model ?? models[0],
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: step?.inputTokens ?? Math.ceil(body.length / 4), output_tokens: 10 },
    };

    if (!json?.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(message));
      return;
    }

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    sseWrite(res, "message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null, usage: { input_tokens: message.usage.input_tokens, output_tokens: 1 } } });
    sseWrite(res, "ping", { type: "ping" });
    for (let index = 0; index < content.length; index++) {
      const block = content[index];
      if (block.type === "text") {
        sseWrite(res, "content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } });
        const half = Math.floor(block.text.length / 2);
        sseWrite(res, "content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text.slice(0, half) } });
        if (scenario.mode === "sse-drop") {
          // Let the headers and first events reach the client, then cut the
          // connection mid-stream (destroying synchronously would discard the
          // buffered headers and look like a connect failure instead).
          await new Promise((r) => setTimeout(r, 50));
          res.socket?.destroy();
          return;
        }
        sseWrite(res, "content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text.slice(half) } });
      } else if (block.type === "thinking") {
        sseWrite(res, "content_block_start", { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } });
        sseWrite(res, "content_block_delta", { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } });
      } else {
        sseWrite(res, "content_block_start", { type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
        const s = JSON.stringify(block.input);
        const half = Math.floor(s.length / 2);
        sseWrite(res, "content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: s.slice(0, half) } });
        sseWrite(res, "content_block_delta", { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: s.slice(half) } });
      }
      sseWrite(res, "content_block_stop", { type: "content_block_stop", index });
    }
    if (res.destroyed) return;
    sseWrite(res, "message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 10 } });
    sseWrite(res, "message_stop", { type: "message_stop" });
    res.end();
  }

  await new Promise((resolve) => server.listen(options.port ?? 0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    scenario,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(() => r()));
    },
  };
}

// CLI: node mock-gateway.mjs <scenario.json> [port] [logFile]
if (import.meta.url === `file://${process.argv[1]}`) {
  const scenarioPath = process.argv[2];
  const scenario = scenarioPath ? JSON.parse(fs.readFileSync(scenarioPath, "utf8")) : {};
  const gw = await startMockGateway({
    scenario,
    port: Number(process.argv[3] || 0),
    logFile: process.argv[4],
    apiKey: process.env.MOCK_GATEWAY_KEY || "test-key",
    models: scenario.models,
  });
  console.log(gw.url);
}
