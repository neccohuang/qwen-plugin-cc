#!/usr/bin/env node
// @ts-check
// PreToolUse hook: if the main Claude agent is about to edit a file inside a
// checkout where an in-place Qwen *write* job is queued/running, ask the user
// first. Fail-open: any error -> no decision (normal permission flow applies).
import fs from "node:fs";
import path from "node:path";

async function main() {
  if (process.env.QWEN_PLUGIN_DEPTH) return;
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const filePath = input?.tool_input?.file_path ?? input?.tool_input?.notebook_path;
  if (!filePath) return;

  const { qwenHome } = await import("../src/utils/fs.mjs");
  const jobsRoot = path.join(qwenHome(), "jobs");
  if (!fs.existsSync(jobsRoot)) return; // plugin never used: do nothing, create nothing

  const abs = path.resolve(input.cwd || process.cwd(), filePath);
  let real = abs;
  try {
    real = fs.realpathSync.native(abs);
  } catch {
    try {
      real = path.join(fs.realpathSync.native(path.dirname(abs)), path.basename(abs));
    } catch {}
  }

  const { listJobs, ACTIVE } = await import("../src/jobs/store.mjs");
  const { isSameProcess } = await import("../src/jobs/process.mjs");
  const { minimatch } = await import("../src/utils/glob.mjs");
  for (const job of listJobs()) {
    if (!ACTIVE.has(job.status) || job.permission_mode !== "write" || job.worktree) continue;
    if (job.worker && !isSameProcess(job.worker)) continue;
    const rel = path.relative(job.working_directory, real);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (job.scope?.length && !job.scope.some((g) => minimatch(rel, g))) continue;
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "ask",
        permissionDecisionReason: `Qwen job ${job.job_id} is currently writing in ${job.working_directory}${job.scope?.length ? ` (scope: ${job.scope.join(", ")})` : ""}. Editing ${rel} now may conflict with it. Wait (/qwen:status ${job.job_id}) or cancel it first.`,
      },
    }));
    return;
  }
}

main().catch(() => {}).finally(() => process.exit(0));
