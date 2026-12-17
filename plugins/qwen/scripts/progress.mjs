#!/usr/bin/env node
// @ts-check
// Prints the active Qwen jobs of this session as one JSON array per line, each
// time they change. Ends once there were none for <idle seconds>.
// Started by hooks/progress.mjs: node progress.mjs <idle seconds>
import { progressReader } from "../src/jobs/progress.mjs";

const idleMs = (Number(process.argv[2]) || 0) * 1000;
const session = process.env.CLAUDE_CODE_SESSION_ID;
process.stdout.on("error", () => process.exit(0)); // Claude Code is gone

if (session) {
  const read = progressReader(session);
  let last = "[]";
  let active = Date.now();
  for (;;) {
    const jobs = read();
    const line = JSON.stringify(jobs);
    if (line !== last) process.stdout.write(`${line}\n`);
    last = line;
    if (jobs.length) active = Date.now();
    else if (Date.now() - active >= idleMs) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
}
