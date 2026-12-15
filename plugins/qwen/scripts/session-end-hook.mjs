#!/usr/bin/env node
// @ts-check
// SessionEnd hook: close this session's login windows and delete their data.
import fs from "node:fs";
import path from "node:path";

async function main() {
  if (process.env.QWEN_PLUGIN_DEPTH) return;
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const session = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}").session_id;
  const { qwenHome } = await import("../src/utils/fs.mjs");
  if (!session || !fs.existsSync(path.join(qwenHome(), "web"))) return;
  const { closeLogins } = await import("../src/web/login-browser.mjs");
  await closeLogins(session);
}

main().catch(() => {}).finally(() => process.exit(0));
