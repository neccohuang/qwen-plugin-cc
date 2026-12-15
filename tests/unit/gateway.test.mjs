import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { src, ROOT } from "../helpers.mjs";
import { pathToFileURL } from "node:url";
import path from "node:path";

const { startMockGateway } = await import(pathToFileURL(path.join(ROOT, "tests", "fixtures", "mock-gateway.mjs")).href);
const gw = await src("gateway/client.mjs");
const { defaultConfig } = await src("config/config.mjs");
const { clearSecrets } = await src("security/redact.mjs");

const KEY = "test-key-12345";
function configFor(url, over = {}) {
  const c = defaultConfig();
  c.gateway.baseUrl = url;
  c.gateway.allowHttpLoopback = true;
  c.gateway.requestTimeoutSeconds = 10;
  Object.assign(c.gateway, over);
  return c;
}
function lastUserText(json) {
  const m = json?.messages?.[json.messages.length - 1];
  return typeof m?.content === "string" ? m.content : "";
}
const SMART = {
  plainText: (json) => (lastUserText(json).includes("ZEBRA-42") ? "ZEBRA-42" : "PONG"),
  steps: [
    { tool: "get_secret_number", input: { label: "alpha" } },
    { text: (json) => {
      const last = json.messages[json.messages.length - 1];
      const tr = last.content.find((b) => b.type === "tool_result");
      return `The tool said: ${typeof tr.content === "string" ? tr.content : tr.content.map((c) => c.text).join("")}`;
    } },
  ],
};

let mock;
before(async () => { mock = await startMockGateway({ apiKey: KEY, scenario: SMART }); });
after(async () => { await mock.close(); clearSecrets(); });

describe("gatewayFetch", () => {
  test("bearer auth header, anthropic-version, URL joined with normalised base", async () => {
    const before = mock.requests.length;
    const res = await gw.gatewayFetch(configFor(`${mock.url}/v1/`), KEY, { path: "/v1/messages", body: { model: "qwen4:35b-a3b", max_tokens: 5, messages: [{ role: "user", content: "hi" }] } });
    assert.equal(res.status, 200);
    const req = mock.requests[before];
    assert.equal(req.path, "/v1/messages");
    assert.equal(req.authorization, "valid");
    assert.equal(req.xApiKey, "absent");
    assert.equal(req.anthropicVersion, gw.ANTHROPIC_VERSION);
  });

  test("x-api-key auth mode", async () => {
    const before = mock.requests.length;
    await gw.gatewayFetch(configFor(mock.url, { authType: "x-api-key" }), KEY, { method: "GET", path: "/v1/models" });
    assert.equal(mock.requests[before].xApiKey, "valid");
    assert.equal(mock.requests[before].authorization, "absent");
  });

  test("401 -> GatewayError with setup hint and no key in message", async () => {
    await assert.rejects(gw.gatewayFetch(configFor(mock.url), "wrong-key-abc", { method: "GET", path: "/v1/models" }), (err) => {
      assert.ok(err instanceof gw.GatewayError);
      assert.equal(err.status, 401);
      assert.equal(err.type, "authentication_error");
      assert.match(err.message, /rejected the API key \(HTTP 401\)/);
      assert.match(err.message, /\/qwen:setup/);
      assert.doesNotMatch(err.message, /wrong-key-abc/);
      return true;
    });
  });

  test("404 -> GatewayError mentioning base URL / model", async () => {
    await assert.rejects(gw.gatewayFetch(configFor(mock.url), KEY, { path: "/v1/nope", body: {} }), (err) => {
      assert.equal(err.status, 404);
      assert.match(err.message, /404.*wrong base URL or unknown model/);
      return true;
    });
    await assert.rejects(gw.gatewayFetch(configFor(mock.url), KEY, { path: "/v1/messages", body: { model: "no-such-model", max_tokens: 1, messages: [] } }), (err) => err.status === 404);
  });

  test("500 -> generic gateway error", async () => {
    const m = await startMockGateway({ apiKey: KEY, scenario: { mode: "500" } });
    try {
      await assert.rejects(gw.gatewayFetch(configFor(m.url), KEY, { path: "/v1/messages", body: {} }), (err) => err.status === 500 && /gateway error HTTP 500 — api_error: mock failure/.test(err.message));
    } finally {
      await m.close();
    }
  });

  test("timeout -> kind timeout", async () => {
    const m = await startMockGateway({ apiKey: KEY, scenario: { mode: "slow", delayMs: 2000 } });
    try {
      await assert.rejects(gw.gatewayFetch(configFor(m.url), KEY, { path: "/v1/messages", body: { model: "qwen4:35b-a3b", messages: [] }, timeoutMs: 150 }), (err) => err.kind === "timeout");
    } finally {
      await m.close();
    }
  });

  test("caller abort -> kind aborted", async () => {
    const m = await startMockGateway({ apiKey: KEY, scenario: { mode: "slow", delayMs: 2000 } });
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100);
      await assert.rejects(gw.gatewayFetch(configFor(m.url), KEY, { path: "/v1/messages", body: { model: "qwen4:35b-a3b", messages: [] }, signal: ac.signal }), (err) => err.kind === "aborted");
    } finally {
      await m.close();
    }
  });

  test("unreachable gateway -> kind network", async () => {
    const srv = http.createServer();
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    await new Promise((r) => srv.close(r));
    await assert.rejects(gw.gatewayFetch(configFor(`http://127.0.0.1:${port}`), KEY, { method: "GET", path: "/v1/models" }), (err) => err.kind === "network" && /cannot reach gateway/.test(err.message));
  });

  test("redirects are never followed", async () => {
    let hits = 0;
    const srv = http.createServer((req, res) => {
      hits++;
      res.writeHead(302, { location: "http://127.0.0.1:1/steal" });
      res.end();
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      await assert.rejects(gw.gatewayFetch(configFor(`http://127.0.0.1:${srv.address().port}`), KEY, { method: "GET", path: "/v1/models" }), (err) => err instanceof gw.GatewayError);
      assert.equal(hits, 1);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  test("refuses unsafe base URL and disabled TLS verification before sending", async () => {
    const before = mock.requests.length;
    await assert.rejects(gw.gatewayFetch(configFor(mock.url, { allowHttpLoopback: false }), KEY, { method: "GET", path: "/v1/models" }), /https/);
    const prev = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
    try {
      await assert.rejects(gw.gatewayFetch(configFor(mock.url), KEY, { method: "GET", path: "/v1/models" }), /NODE_TLS_REJECT_UNAUTHORIZED=0/);
    } finally {
      if (prev === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prev;
    }
    assert.equal(mock.requests.length, before, "no request sent");
  });
});

describe("describeHttpError", () => {
  test("status mapping", () => {
    assert.match(gw.describeHttpError(403), /denied the request \(HTTP 403\)/);
    assert.match(gw.describeHttpError(429, "rate_limit_error", "slow down"), /rate limited.*rate_limit_error: slow down/);
    assert.equal(gw.describeHttpError(502), "gateway error HTTP 502");
    assert.ok(gw.describeHttpError(500, "t", "x".repeat(1000)).length < 400);
  });
});

describe("listGatewayModels", () => {
  test("returns model ids", async () => {
    assert.deepEqual(await gw.listGatewayModels(configFor(mock.url), KEY), ["qwen4:35b-a3b"]);
  });
  test("null when the gateway has no /v1/models", async () => {
    const m = await startMockGateway({ apiKey: KEY, disableModels: true });
    try {
      assert.equal(await gw.listGatewayModels(configFor(m.url), KEY), null);
    } finally {
      await m.close();
    }
  });
  test("auth errors propagate", async () => {
    await assert.rejects(gw.listGatewayModels(configFor(mock.url), "bad-key-0000"), (err) => err.status === 401);
  });
});

describe("collectStream", () => {
  const streamReq = (url, body = {}) => gw.gatewayFetch(configFor(url), KEY, { path: "/v1/messages", body: { model: "qwen4:35b-a3b", max_tokens: 50, stream: true, messages: [{ role: "user", content: "hi" }], ...body } });

  test("reassembles text", async () => {
    const res = await streamReq(mock.url);
    const m = await gw.collectStream(res);
    assert.equal(m.model, "qwen4:35b-a3b");
    assert.equal(m.stop_reason, "end_turn");
    assert.deepEqual(m.content, [{ type: "text", text: "PONG" }]);
  });

  test("reassembles tool_use input from partial JSON", async () => {
    const res = await streamReq(mock.url, { tools: [{ name: "get_secret_number", input_schema: { type: "object" } }] });
    const m = await gw.collectStream(res);
    assert.equal(m.stop_reason, "tool_use");
    assert.equal(m.content[0].type, "tool_use");
    assert.equal(m.content[0].name, "get_secret_number");
    assert.deepEqual(m.content[0].input, { label: "alpha" });
  });

  test("sse-drop: connection cut mid-stream -> GatewayError kind stream", async () => {
    const m = await startMockGateway({ apiKey: KEY, scenario: { mode: "sse-drop", plainText: "this text will be cut in half" } });
    try {
      const res = await streamReq(m.url);
      await assert.rejects(gw.collectStream(res), (err) => err instanceof gw.GatewayError && err.kind === "stream");
    } finally {
      await m.close();
    }
  });

  test("stream that ends without message_stop is an error", async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: message_start\ndata: {"type":"message_start","message":{"model":"m"}}\n\n`);
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const res = await streamReq(`http://127.0.0.1:${srv.address().port}`);
      await assert.rejects(gw.collectStream(res), /ended before message_stop/);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  test("error event and malformed data are reported", async () => {
    const bodies = [
      [`event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n`, /stream error: overloaded_error: busy/],
      [`event: message_start\ndata: {not json\n\n`, /malformed SSE data/],
    ];
    for (const [body, re] of bodies) {
      const srv = http.createServer((req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(body);
      });
      await new Promise((r) => srv.listen(0, "127.0.0.1", r));
      try {
        const res = await streamReq(`http://127.0.0.1:${srv.address().port}`);
        await assert.rejects(gw.collectStream(res), re);
      } finally {
        await new Promise((r) => srv.close(r));
      }
    }
  });
});

describe("runProbes", () => {
  test("all probes pass against a well-behaved gateway", async () => {
    const results = await gw.runProbes(configFor(mock.url), KEY, "qwen4:35b-a3b");
    const byName = Object.fromEntries(results.map((r) => [r.name, r]));
    assert.deepEqual(Object.keys(byName), ["authentication", "non-streaming", "sse-streaming", "tool-calling", "tool-result-multi-turn", "request-cancellation", "error-handling", "context"]);
    for (const r of results) {
      assert.equal(r.ok, true, `${r.name}: ${r.detail}`);
      assert.equal(typeof r.ms, "number");
    }
    assert.match(byName["non-streaming"].detail, /PONG/);
    assert.match(byName["tool-calling"].detail, /get_secret_number\(\{"label":"alpha"\}\)/);
    assert.match(byName["error-handling"].detail, /HTTP 404/);
    assert.match(byName.context.detail, /count_tokens supported/);
  });

  test("`only` restricts which probes run", async () => {
    const results = await gw.runProbes(configFor(mock.url), KEY, "qwen4:35b-a3b", { only: ["non-streaming"] });
    assert.deepEqual(results.map((r) => r.name), ["non-streaming"]);
  });

  test("model that ignores tools: tool probes fail, multi-turn reported as skipped", async () => {
    const m = await startMockGateway({ apiKey: KEY, scenario: { ...SMART, mode: "no-tools" } });
    try {
      const results = await gw.runProbes(configFor(m.url), KEY, "qwen4:35b-a3b");
      const byName = Object.fromEntries(results.map((r) => [r.name, r]));
      assert.equal(byName["tool-calling"].ok, false);
      assert.match(byName["tool-calling"].detail, /did not emit tool_use/);
      assert.equal(byName["tool-result-multi-turn"].ok, false);
      assert.match(byName["tool-result-multi-turn"].detail, /skipped/);
      assert.equal(byName["non-streaming"].ok, true);
    } finally {
      await m.close();
    }
  });

  test("gateway that truncates the start of long prompts fails the context probe", async () => {
    const m = await startMockGateway({ apiKey: KEY, scenario: { ...SMART, plainText: () => "I don't know" } });
    try {
      const results = await gw.runProbes(configFor(m.url), KEY, "qwen4:35b-a3b", { only: ["context"] });
      assert.equal(results[0].ok, false);
      assert.match(results[0].detail, /lost its beginning/);
    } finally {
      await m.close();
    }
  });

  test("wrong API key: authentication still ok (invalid key rejected) but other probes fail with 401", async () => {
    const results = await gw.runProbes(configFor(mock.url), "not-the-key", "qwen4:35b-a3b", { only: ["authentication", "non-streaming"] });
    assert.equal(results[0].ok, true);
    assert.equal(results[1].ok, false);
    assert.match(results[1].detail, /HTTP 401/);
  });
});
