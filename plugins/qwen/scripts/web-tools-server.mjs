#!/usr/bin/env node
// @ts-check
// MCP server started by the isolated runtime for research jobs only.
//   node web-tools-server.mjs <download-dir>
import { createWebTools } from "../src/web/tools.mjs";
import { serve } from "../src/web/mcp-server.mjs";

const impl = createWebTools({
  dir: process.argv[2],
  // Tests serve pages from loopback; a real job never sets this variable.
  allowed: process.env.QWEN_WEB_TEST_ALLOW_LOOPBACK === "1" ? () => true : undefined,
});
serve(impl).on("close", () => process.exit(0));
