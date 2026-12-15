// @ts-check
import { parseFlags } from "../cli/args.mjs";
import { prepareJob, spawnWorker, UserError, READ_ONLY_KINDS } from "../jobs/launcher.mjs";
import { readJob, readJobFile, TERMINAL } from "../jobs/store.mjs";
import { renderResult, renderJobDetail } from "../cli/render.mjs";
import { readEvents } from "../jobs/store.mjs";
import { loadGlobalConfig, RETURN_MODES, EFFORTS } from "../config/config.mjs";

export const TASK_FLAGS = {
  model: { type: "string" },
  background: { type: "boolean" },
  wait: { type: "boolean" },
  write: { type: "boolean" },
  "read-only": { type: "boolean" },
  worktree: { type: "boolean" },
  "worktree-path": { type: "string" },
  "include-uncommitted": { type: "boolean" },
  "exclude-uncommitted": { type: "boolean" },
  timeout: { type: "number" },
  "max-turns": { type: "number" },
  effort: { type: "string" },
  resume: { type: "boolean" },
  "job-id": { type: "string" },
  scope: { type: "list" },
  base: { type: "string" },
  out: { type: "string" },
  login: { type: "string" },
  "allow-domain": { type: "list" },
  "return-mode": { type: "string" },
  "wait-seconds": { type: "number" },
  json: { type: "boolean" },
  // delegation envelope fields (used by the qwen-agent subagent)
  "coding-standards": { type: "string" },
  "architecture": { type: "string" },
  acceptance: { type: "list" },
  "test-requirements": { type: "list" },
};

/** Claude Code's Bash tool times out at 10 minutes; stay below it. */
const DEFAULT_WAIT_SECONDS = 540;

export async function taskCommand(kind, tokens, { stdinEnvelope, ignoredFlags = [] } = {}) {
  const { flags, positional, errors } = parseFlags(tokens, TASK_FLAGS);
  if (errors.length) throw new UserError(errors.join("; "));
  if (flags.background && flags.wait) throw new UserError("--background and --wait are mutually exclusive");
  if (flags["include-uncommitted"] && flags["exclude-uncommitted"]) throw new UserError("--include-uncommitted and --exclude-uncommitted are mutually exclusive");
  if (flags["return-mode"] && !RETURN_MODES.includes(flags["return-mode"])) throw new UserError(`--return-mode must be one of ${RETURN_MODES.join(", ")}`);
  if (flags.timeout !== undefined && !(flags.timeout >= 30 && flags.timeout <= 86400)) throw new UserError("--timeout is in seconds (30–86400)");
  if (flags["max-turns"] !== undefined && !(Number.isInteger(flags["max-turns"]) && flags["max-turns"] >= 1 && flags["max-turns"] <= 500)) throw new UserError("--max-turns must be 1–500");

  const env = stdinEnvelope ?? {};
  if (env.timeout_seconds !== undefined && !(Number.isInteger(env.timeout_seconds) && env.timeout_seconds >= 30 && env.timeout_seconds <= 86400)) throw new UserError("envelope timeout_seconds must be an integer 30–86400");
  if (env.max_turns !== undefined && !(Number.isInteger(env.max_turns) && env.max_turns >= 1 && env.max_turns <= 500)) throw new UserError("envelope max_turns must be an integer 1–500");
  const effort = flags.effort ?? env.effort;
  if (effort !== undefined && !EFFORTS.includes(effort)) throw new UserError(`effort must be one of ${EFFORTS.join(", ")}`);
  const task = [env.task, positional.join(" ")].filter((s) => s && String(s).trim()).join("\n\n");
  const resume = flags.resume || kind === "resume" ? (flags["job-id"] ?? true) : undefined;
  const started = Date.now();
  const job = await prepareJob({
    kind: kind === "resume" ? (env.kind ?? "task") : kind,
    task,
    cwd: process.cwd(),
    write: flags.write ?? env.permission_mode === "write",
    readOnly: flags["read-only"] ?? env.permission_mode === "read-only",
    model: flags.model ?? env.model,
    worktree: flags.worktree ?? env.worktree === true,
    worktreePath: flags["worktree-path"] ?? (typeof env.worktree === "string" ? env.worktree : undefined),
    uncommitted: flags["include-uncommitted"] ? "include" : flags["exclude-uncommitted"] ? "exclude" : env.include_uncommitted === true ? "include" : env.include_uncommitted === false ? "exclude" : undefined,
    timeoutSeconds: flags.timeout ?? env.timeout_seconds,
    maxTurns: flags["max-turns"] ?? env.max_turns,
    effort,
    scope: flags.scope ?? env.allowed_file_scope,
    base: flags.base ?? env.base,
    out: flags.out ?? env.out,
    login: flags.login ?? env.login,
    allowDomains: flags["allow-domain"] ?? (env.allow_domains === undefined ? undefined : [env.allow_domains].flat()),
    resume,
    returnMode: flags["return-mode"] ?? env.return_mode,
    codingStandards: flags["coding-standards"] ?? env.coding_standards,
    architectureConstraints: flags.architecture ?? env.architecture_constraints,
    acceptanceCriteria: flags.acceptance ?? env.acceptance_criteria,
    testRequirements: flags["test-requirements"] ?? env.test_requirements,
    extraWarnings: ignoredFlags.length ? [`${ignoredFlags.join(", ")} appeared inside the description and was treated as text; put flags before the description`] : [],
    parentSessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null,
  });
  spawnWorker(job.job_id);

  if (flags.background) {
    if (flags.json) return JSON.stringify({ job_id: job.job_id, status: "queued", background: true, working_directory: job.working_directory, worktree: job.worktree, branch: job.branch }, null, 2);
    return [
      `Qwen ${job.kind} job **${job.job_id}** started in the background (${job.permission_mode}, model ${job.model}).`,
      job.worktree ? `Worktree: ${job.worktree} (branch ${job.branch})` : job.out_dir ? `Downloads go to: ${job.out_dir}` : `Working directory: ${job.working_directory}`,
      ...(job.warnings ?? []).map((w) => `⚠ ${w}`),
      "",
      `Progress: /qwen:status ${job.job_id} · Result: /qwen:result ${job.job_id} · Cancel: /qwen:cancel ${job.job_id}`,
    ].join("\n");
  }
  return waitAndRender(job.job_id, { waitSeconds: flags["wait-seconds"] ?? Math.max(30, DEFAULT_WAIT_SECONDS - Math.round((Date.now() - started) / 1000)), json: flags.json });
}

/** Answer the question a job stopped with. Takes no options that change what the job may do. */
export async function answerCommand(tokens) {
  const { flags, positional, errors } = parseFlags(tokens, { "job-id": { type: "string" }, background: { type: "boolean" }, "wait-seconds": { type: "number" }, json: { type: "boolean" } });
  if (errors.length) throw new UserError(errors.join("; "));
  if (!flags["job-id"]) throw new UserError("answer needs --job-id <id>");
  const task = positional.join(" ").trim();
  if (!task) throw new UserError("the answer is empty");
  const started = Date.now();
  const job = await prepareJob({ kind: "task", task, cwd: process.cwd(), resume: flags["job-id"], answer: true, parentSessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null });
  spawnWorker(job.job_id);
  if (flags.background) return flags.json ? JSON.stringify({ job_id: job.job_id, status: "queued", background: true }, null, 2) : `Answered. The job continues in the background as **${job.job_id}**.`;
  return waitAndRender(job.job_id, { waitSeconds: flags["wait-seconds"] ?? Math.max(30, DEFAULT_WAIT_SECONDS - Math.round((Date.now() - started) / 1000)), json: flags.json });
}

export async function waitAndRender(jobId, { waitSeconds = DEFAULT_WAIT_SECONDS, json = false, returnMode } = {}) {
  const deadline = Date.now() + waitSeconds * 1000;
  let job = readJob(jobId);
  while (!TERMINAL.has(job.status) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    job = readJob(jobId);
  }
  if (!TERMINAL.has(job.status)) {
    if (json) return JSON.stringify({ job_id: jobId, status: job.status, note: "still running; poll with status/result" }, null, 2);
    return `${renderJobDetail(job, readEvents(jobId, { tail: 8 }))}\n\nThe job is still running (waited ${waitSeconds}s). It continues in the background — check /qwen:status ${jobId} later.`;
  }
  return renderStoredResult(job, { json, returnMode });
}

export function renderStoredResult(job, { json = false, returnMode, full = false } = {}) {
  const raw = readJobFile(job.job_id, "result.json");
  const result = raw ? JSON.parse(raw) : null;
  const cfg = loadGlobalConfig();
  const mode = full ? "full" : returnMode ?? job.return_mode ?? cfg.results.returnMode;
  if (json) {
    if (!result) return JSON.stringify({ job_id: job.job_id, status: job.status, error: job.error ?? null }, null, 2);
    if (mode === "local") return JSON.stringify({ job_id: job.job_id, status: job.status, return_mode: "local", change_state: result.change_state, files_changed: result.files_verified === false && !result.files_changed.length ? null : result.files_changed.length, tests_executed: result.tests.executed, local_result: `result.json in job directory` }, null, 2);
    const view = { ...result, status: job.status };
    if (mode === "summary") delete view.final_text;
    return JSON.stringify(view, null, 2);
  }
  const diff = mode === "full" ? readJobFile(job.job_id, "diff.patch") : null;
  return renderResult(job, result ?? { error: job.error, files_changed: [], tests: { executed: false, runs: [] }, warnings: [] }, { returnMode: mode, maxChars: cfg.results.maxOutputChars, diff });
}

export { READ_ONLY_KINDS };
