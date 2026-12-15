// @ts-check
import { parseFlags } from "../cli/args.mjs";
import { listJobs, readJob, resolveJobRef, reconcile, readEvents, updateJob, nowIso, ACTIVE, TERMINAL } from "../jobs/store.mjs";
import { terminateVerified, isSameProcess } from "../jobs/process.mjs";
import { renderJobsTable, renderJobDetail, publicJob } from "../cli/render.mjs";
import { renderStoredResult, waitAndRender } from "./tasks.mjs";
import { repoRoot, projectId } from "../git/git.mjs";
import { removeJobWorktree } from "../worktree/worktree.mjs";
import { UserError } from "../jobs/launcher.mjs";
import { RETURN_MODES } from "../config/config.mjs";

function currentProjectId() {
  const root = repoRoot(process.cwd()) ?? process.cwd();
  return projectId(root);
}

export async function statusCommand(tokens) {
  const { flags, positional } = parseFlags(tokens, { all: { type: "boolean" }, json: { type: "boolean" }, wait: { type: "boolean" }, "wait-seconds": { type: "number" }, "job-id": { type: "string" }, tail: { type: "number" } });
  await reconcile();
  const ref = flags["job-id"] ?? positional[0];
  if (ref) {
    const job = resolveJobRef(ref, { projectId: flags.all ? undefined : currentProjectId() });
    if (flags.wait) return waitAndRender(job.job_id, { waitSeconds: flags["wait-seconds"] ?? 540, json: flags.json });
    if (flags.json) return JSON.stringify({ ...publicJob(job), recent_events: job.return_mode === "local" ? [] : readEvents(job.job_id, { tail: flags.tail ?? 20 }) }, null, 2);
    return renderJobDetail(job, readEvents(job.job_id, { tail: flags.tail ?? 15 }));
  }
  let jobs = listJobs();
  if (!flags.all) jobs = jobs.filter((j) => j.project_id === currentProjectId());
  const active = jobs.filter((j) => ACTIVE.has(j.status));
  const recent = jobs.filter((j) => TERMINAL.has(j.status)).slice(0, 10);
  if (flags.json) return JSON.stringify({ active: active.map(publicJob), recent: recent.map(publicJob) }, null, 2);
  return [`### Active Qwen jobs (${active.length})`, renderJobsTable(active), "", "### Recent", renderJobsTable(recent)].join("\n");
}

export async function jobsCommand(tokens) {
  const { flags } = parseFlags(tokens, { all: { type: "boolean" }, json: { type: "boolean" }, limit: { type: "number" }, cleanup: { type: "string" }, "delete-branch": { type: "boolean" }, "discard-ignored": { type: "boolean" } });
  await reconcile();
  if (flags.cleanup) return cleanup(flags.cleanup, { deleteBranch: !!flags["delete-branch"], discardIgnored: !!flags["discard-ignored"] });
  let jobs = listJobs();
  if (!flags.all) jobs = jobs.filter((j) => j.project_id === currentProjectId());
  jobs = jobs.slice(0, flags.limit ?? 30);
  if (flags.json) return JSON.stringify(jobs.map(publicJob), null, 2);
  return `### Qwen jobs${flags.all ? " (all projects)" : " (this project)"}\n${renderJobsTable(jobs)}`;
}

export async function resultCommand(tokens) {
  const { flags, positional } = parseFlags(tokens, { json: { type: "boolean" }, full: { type: "boolean" }, "job-id": { type: "string" }, "return-mode": { type: "string" } });
  if (flags["return-mode"] && !RETURN_MODES.includes(flags["return-mode"])) throw new UserError(`--return-mode must be one of ${RETURN_MODES.join(", ")}`);
  await reconcile();
  const job = resolveJobRef(flags["job-id"] ?? positional[0] ?? "latest", { projectId: currentProjectId() });
  if (!TERMINAL.has(job.status)) return `${renderJobDetail(job, readEvents(job.job_id, { tail: 8 }))}\n\nJob ${job.job_id} is still ${job.status}; no result yet.`;
  return renderStoredResult(job, { json: flags.json, full: flags.full, returnMode: flags["return-mode"] });
}

export async function cancelCommand(tokens) {
  const { flags, positional } = parseFlags(tokens, { json: { type: "boolean" }, "job-id": { type: "string" }, all: { type: "boolean" } });
  await reconcile();
  const ref = flags["job-id"] ?? positional[0];
  const job = ref
    ? resolveJobRef(ref, { projectId: currentProjectId() })
    : resolveJobRef("latest", { projectId: currentProjectId(), predicate: (j) => ACTIVE.has(j.status) });
  if (!ACTIVE.has(job.status)) return `Job ${job.job_id} is already ${job.status}; nothing to cancel.`;
  let detail;
  if (job.worker && isSameProcess(job.worker)) {
    const r = await terminateVerified(job.worker);
    detail = r.delivered ? `stopped worker pid ${job.worker.pid} and ${r.killedDescendants} child process(es)` : r.reason;
  } else {
    detail = "worker process not found (it may have just exited); no process was signalled";
  }
  // The worker normally records `cancelled` itself; make sure the record is terminal.
  for (let i = 0; i < 20 && !TERMINAL.has(readJob(job.job_id).status); i++) await new Promise((r) => setTimeout(r, 250));
  const after = await updateJob(job.job_id, (j) => (TERMINAL.has(j.status) ? {} : { status: "cancelled", finished_at: nowIso(), error: "cancelled by user" }));
  if (flags.json) return JSON.stringify({ job_id: job.job_id, status: after.status, detail }, null, 2);
  return `Job ${job.job_id}: ${after.status}. ${detail}.${job.worktree ? `\nIts worktree is kept: ${job.worktree}` : ""}`;
}

async function cleanup(ref, { deleteBranch, discardIgnored }) {
  const job = resolveJobRef(ref, { projectId: currentProjectId() });
  if (!TERMINAL.has(job.status)) throw new UserError(`job ${job.job_id} is ${job.status}; cancel it first`);
  if (!job.worktree) return `Job ${job.job_id} has no worktree; nothing to clean up.`;
  if (!job.worktree_owned) return `${job.worktree} was not created by the plugin; it is left alone.`;
  const r = removeJobWorktree({ mainRoot: job.project_root, wtPath: job.worktree, branch: job.branch, deleteBranch, discardIgnored });
  if (!r.removed) return `Worktree not removed: ${r.reason}`;
  return `Removed worktree ${job.worktree}.${deleteBranch ? (r.branchDeleted ? ` Deleted merged branch ${job.branch}.` : ` Branch ${job.branch} kept (not fully merged).`) : ` Branch ${job.branch} kept.`}`;
}
