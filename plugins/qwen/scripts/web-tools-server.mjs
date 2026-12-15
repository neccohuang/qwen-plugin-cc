#!/usr/bin/env node
// @ts-check
// MCP server started by the isolated runtime for research and download jobs.
//   node web-tools-server.mjs <job-folder> <tool,tool> [<login-window-folder>]
import { createWebTools } from "../src/web/tools.mjs";
import { serve } from "../src/web/mcp-server.mjs";
import { withProgressLimit } from "../src/web/progress.mjs";

const [dir, tools, login] = process.argv.slice(2);
const { close, ...impl } = createWebTools({
  dir,
  login: login || null,
  // Tests serve pages from loopback; a real job never sets this variable.
  allowed: process.env.QWEN_WEB_TEST_ALLOW_LOOPBACK === "1" ? () => true : undefined,
});
const stop = () => close().finally(() => process.exit(0));
serve(withProgressLimit(impl), { tools: tools.split(",") }).on("close", stop);
for (const s of /** @type {const} */ (["SIGTERM", "SIGINT", "SIGHUP"])) process.on(s, stop);
