// @ts-check
// Structured job result. Facts (files changed, diff, tests, denials) come from
// git and from the runtime's real tool events. The model's own report is kept
// separately under `agent_report` and is never used as evidence.
import { PROTECTED_PATHS } from "../permissions/profiles.mjs";
import { minimatch } from "../utils/glob.mjs";
import { parseReport } from "../prompts/builder.mjs";

/**
 * Changed files a job was not allowed to touch: outside the scope, or protected
 * configuration. Scope globs are relative to the working directory, git paths
 * to the repository root.
 */
export function scopeViolations(filesChanged, scope, scopePrefix = "") {
  return filesChanged.filter((f) => {
    if (PROTECTED_PATHS.some((g) => minimatch(f, g))) return true;
    if (!scope.length) return false;
    if (scopePrefix && !f.startsWith(`${scopePrefix}/`)) return true;
    const rel = scopePrefix ? f.slice(scopePrefix.length + 1) : f;
    return !scope.some((g) => minimatch(rel, g));
  });
}

/** Automatic answers in a row before the user has to step in. */
export const MAX_ANSWERS = 2;

/** Task kinds whose purpose is to change files. */
const CHANGE_KINDS = new Set(["implement", "fix"]);

/**
 * Whether files changed, so nobody has to infer it from the status:
 * a model can say "done" without having changed anything.
 * @returns {"changed"|"none"|"unknown"|"not-allowed"}
 */
function changeState(job, filesChanged, verifiable) {
  if (job.permission_mode === "read-only") return "not-allowed";
  if (filesChanged.length) return "changed";
  return verifiable ? "none" : "unknown";
}

export function buildResult({ job, outcome, failure, filesChanged, diffStat, gitInfo, warnings = [], scopePrefix = "", verifiable = true, filesSource = "git", downloads = null }) {
  const report = parseReport(outcome?.finalText);
  const scope = job.scope ?? [];
  const outOfScope = scopeViolations(filesChanged, scope, scopePrefix);
  const statMap = new Map((diffStat ?? []).map((s) => [s.path, s]));
  const testRuns = outcome?.testRuns ?? [];
  const executed = testRuns.filter((t) => !t.denied);
  // Earlier failing runs are normal while fixing; only the last run describes the final state.
  const lastRun = executed.at(-1);
  const last = lastRun?.interrupted ? undefined : lastRun;
  const w = [...warnings];
  if (job.permission_mode === "read-only" && CHANGE_KINDS.has(job.kind)) w.push(`this ${job.kind} job was read-only, so nothing was changed; run it again with --write to apply changes`);
  if (outOfScope.length) w.push(`files changed outside the allowed scope: ${outOfScope.join(", ")}`);
  if (job.permission_mode === "read-only" && filesChanged.length) {
    w.push(`working tree changed during a read-only job (${filesChanged.length} file(s)); the agent had no write tools, so this was likely another process — verify`);
  }
  if (report.tests.length && !executed.length) w.push("the agent's report mentions tests, but no test command was actually executed");
  if (last && outcome?.editedAfterLastTest) w.push("files were edited after the last test run; the test result may not describe the final code");
  if (lastRun?.interrupted) w.push("the last test command was cut off or left running in the background; its result is unknown");
  const cut = (outcome?.responses ?? []).filter((r) => !r.stop_reason).length;
  if (cut) w.push(`the gateway cut off ${cut} model response(s) before they finished (the model server may have restarted or run out of memory); the runtime retried on the same gateway`);
  if (downloads?.failed.length) w.push(`${downloads.failed.length} download(s) failed`);
  if (downloads && !downloads.files.length && report.changes.length) w.push("the agent's report lists files, but nothing was downloaded");
  if (outcome?.blockedDomains?.length) w.push(`commands tried to reach blocked site(s): ${outcome.blockedDomains.join(", ")}. If you trust them, run the task again with --allow-domain <site>; you will be asked to confirm`);
  if (outcome?.apiRetries) w.push(`the gateway connection was interrupted or failed ${outcome.apiRetries} time(s) during the run and the request was retried on the same gateway`);
  if (outcome?.permissionDenials?.length) w.push(`${outcome.permissionDenials.length} tool call(s) were denied by the permission policy`);

  return {
    job_id: job.job_id,
    kind: job.kind,
    status: job.status,
    model: job.model,
    permission_mode: job.permission_mode,
    summary: report.summary ?? firstLines(outcome?.finalText, 3) ?? (failure ? `failed: ${failure}` : ""),
    ...(job.status === "needs_help" ? { help: { ...report.help, answers_given: job.help_round ?? 0, answers_allowed: MAX_ANSWERS } } : {}),
    verdict: report.verdict,
    findings: report.findings,
    error: failure ?? null,
    files_changed: filesChanged.map((p) => ({ path: p, added: statMap.get(p)?.added ?? null, removed: statMap.get(p)?.removed ?? null })),
    ...(downloads ? { downloads } : {}),
    change_state: changeState(job, filesChanged, verifiable),
    files_verified: verifiable,
    files_source: filesSource,
    out_of_scope_files: outOfScope,
    tests: {
      executed: executed.length > 0,
      source: "runtime tool events (actual command output)",
      runs: executed.map((t) => ({ command: t.command, exit_code: t.exit_code, passed: t.passed, failed: t.failed, ...(t.interrupted ? { interrupted: true } : {}) })),
      passed: last?.passed ?? null,
      failed: last?.failed ?? null,
      counts_from: last ? "last test run" : null,
      last_run_succeeded: !last || (last.exit_code === null && last.failed === null) ? null : last.exit_code === null ? last.failed === 0 && (last.passed ?? 0) > 0 : last.exit_code === 0,
    },
    git: gitInfo,
    blocked_domains: outcome?.blockedDomains ?? [],
    permission_denials: outcome?.permissionDenials ?? [],
    warnings: w,
    remaining_tasks: report.remaining,
    agent_report: {
      note: "self-reported by the model; not verified",
      changes: report.changes,
      tests: report.tests,
    },
    final_text: outcome?.finalText ?? "",
    session: { agent_session_id: outcome?.sessionId ?? null, num_turns: outcome?.numTurns ?? 0, duration_ms: outcome?.durationMs ?? null, effort: job.effort ?? null },
    review_required: true,
  };
}

function firstLines(text, n) {
  if (!text) return null;
  return text.trim().split("\n").slice(0, n).join(" ").slice(0, 400);
}
