// @ts-check
// Minimal MCP stdio server (newline-delimited JSON-RPC) for the web tools.
import readline from "node:readline";
import { WEB_TOOLS } from "./tools.mjs";

/**
 * @param {Record<string, (args: any) => Promise<string>>} impl
 * @param {{ tools?: string[], input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream }} [io]
 */
export function serve(impl, { tools = WEB_TOOLS.map((t) => t.name), input = process.stdin, output = process.stdout } = {}) {
  const send = (/** @type {any} */ m) => output.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  const rl = readline.createInterface({ input });
  rl.on("line", async (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return send({ id: null, error: { code: -32700, message: "parse error" } });
    }
    const { id, method, params } = msg ?? {};
    if (id === undefined) return; // notification
    if (method === "initialize") return send({ id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "qwen-web", version: "1.0.0" } } });
    if (method === "ping") return send({ id, result: {} });
    if (method === "tools/list") return send({ id, result: { tools: WEB_TOOLS.filter((t) => tools.includes(t.name)) } });
    if (method !== "tools/call") return send({ id, error: { code: -32601, message: `unknown method ${method}` } });
    const fn = tools.includes(params?.name) ? impl[params.name] : null;
    if (!fn) return send({ id, error: { code: -32602, message: `unknown tool ${params?.name}` } });
    try {
      send({ id, result: { content: [{ type: "text", text: await fn(params.arguments ?? {}) }] } });
    } catch (err) {
      send({ id, result: { isError: true, content: [{ type: "text", text: /** @type {Error} */ (err).message }] } });
    }
  });
  return rl;
}
