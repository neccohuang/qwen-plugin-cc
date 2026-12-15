// @ts-check
// Persistent job store: one directory per job under <qwenHome>/jobs/<job_id>/.
//   job.json      the job record (no secrets)
//   prompt.md     prompt sent to the agent
//   events.jsonl  redacted runtime events (live log)
//   worker.log    worker process output (diagnostics)
//   result.json   structured result
//   diff.patch    git diff produced by the job (write jobs)
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { qwenHome, ensurePrivateDir, readJson, writeJsonAtomic, withLock, appendPrivate } from "../utils/fs.mjs";
import { isSameProcess, terminateOrphanGroup } from "./process.mjs";
import { redact } from "../security/redact.mjs";

export const TERMINAL = new Set(["completed", "failed", "cancelled", "timed_out", "interrupted", "needs_help"]);
export const ACTIVE = new Set(["queued", "running"]);
export const JOB_ID_RE = /^job-[a-z0-9]{6,12}-[a-f0-9]{4}$/;
const MAX_HISTORY = 200;

export function jobsDir() {
  return ensurePrivateDir(path.join(qwenHome(), "jobs"));
}

function lockDir() {
  return path.join(qwenHome(), "locks", "jobs");
}

export function jobDir(id) {
  if (!JOB_ID_RE.test(id)) throw new Error(`invalid job id: ${id}`);
  return path.join(jobsDir(), id);
}

export function newJobId() {
  return `job-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
}

export function nowIso() {
  return new Date().toISOString();
}

export function createJob(record) {
  const dir = jobDir(record.job_id);
  ensurePrivateDir(dir);
  const job = { status: "queued", created_at: nowIso(), started_at: null, finished_at: null, exit_code: null, result: null, ...record };
  writeJsonAtomic(path.join(dir, "job.json"), redact(job));
  return job;
}

export function readJob(id) {
  const job = readJson(path.join(jobDir(id), "job.json"), null);
  if (!job) throw new Error(`job not found: ${id}`);
  return job;
}

/** @template T @param {() => T | Promise<T>} fn @returns {Promise<T>} */
export function withStoreLock(fn) {
  return withLock(lockDir(), async () => fn());
}

export async function updateJob(id, patchOrFn) {
  return withLock(lockDir(), async () => {
    const job = readJob(id);
    const patch = typeof patchOrFn === "function" ? patchOrFn(job) : patchOrFn;
    const next = { ...job, ...patch, updated_at: nowIso() };
    writeJsonAtomic(path.join(jobDir(id), "job.json"), redact(next));
    return next;
  });
}

export function appendEvent(id, event) {
  appendPrivate(path.join(jobDir(id), "events.jsonl"), JSON.stringify(redact({ ts: nowIso(), ...event })) + "\n");
}

export function readEvents(id, { tail = 50 } = {}) {
  const file = path.join(jobDir(id), "events.jsonl");
  if (!fs.existsSync(file)) return [];
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  return lines.slice(-tail).map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return { type: "unparseable" };
    }
  });
}

export function writeJobFile(id, name, content) {
  const file = path.join(jobDir(id), name);
  fs.writeFileSync(file, typeof content === "string" ? redact(content) : JSON.stringify(redact(content), null, 2), { mode: 0o600 });
  return file;
}

export function readJobFile(id, name) {
  const file = path.join(jobDir(id), name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

/** All job records, newest first. */
export function listJobs() {
  const dir = jobsDir();
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (!JOB_ID_RE.test(name)) continue;
    const job = readJson(path.join(dir, name, "job.json"), null);
    if (job) out.push(job);
  }
  return out.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
}

/**
 * Mark active jobs whose worker process is gone as `interrupted` (crash,
 * reboot, kill -9). Safe to call often.
 */
export async function reconcile() {
  const changed = [];
  for (const job of listJobs()) {
    if (!ACTIVE.has(job.status)) continue;
    if (job.worker && isSameProcess(job.worker)) continue;
    // A queued job whose worker has not registered yet gets a short grace period.
    if (!job.worker && Date.now() - Date.parse(job.created_at) < 15000) continue;
    // The agent may outlive a killed worker: stop it before its slot and
    // checkout are given to another job.
    /** @type {any[]} */
    let unknown = [];
    if (job.worker) {
      const r = await terminateOrphanGroup(job.worker, [job.job_id, job.agent_session_id].filter(Boolean));
      if (!r.clean) continue;
      unknown = r.unknown.map(({ pid, started }) => ({ pid, started }));
    }
    await updateJob(job.job_id, (j) =>
      // Re-check under the lock: a worker may have registered in the meantime.
      ACTIVE.has(j.status) && !(j.worker && isSameProcess(j.worker))
        ? { status: "interrupted", ...(unknown.length ? { unattributed_processes: unknown } : {}), finished_at: nowIso(), error: "worker process is no longer running (crash, reboot or kill)" }
        : {}
    );
    changed.push(job.job_id);
  }
  return changed;
}

/**
 * Concurrency gate: atomically move a queued job to running if fewer than
 * `max` jobs are running. Returns true when the slot was acquired.
 */
export async function tryAcquireSlot(id, max) {
  await reconcile();
  return withLock(lockDir(), async () => {
    const running = listJobs().filter((j) => j.status === "running" && j.job_id !== id);
    const job = readJob(id);
    if (job.status !== "queued") return false;
    // FIFO: only the oldest queued jobs may take free slots.
    const queued = listJobs().filter((j) => j.status === "queued").sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const position = queued.findIndex((j) => j.job_id === id);
    if (running.length + position >= max) return false;
    const next = { ...job, status: "running", started_at: nowIso(), updated_at: nowIso() };
    writeJsonAtomic(path.join(jobDir(id), "job.json"), redact(next));
    return true;
  });
}

/** Remove the oldest finished jobs beyond MAX_HISTORY (job dirs only; never worktrees). */
export function pruneHistory() {
  const finished = listJobs().filter((j) => TERMINAL.has(j.status));
  for (const job of finished.slice(MAX_HISTORY)) {
    fs.rmSync(jobDir(job.job_id), { recursive: true, force: true });
  }
}

/** Resolve "latest" / prefix / explicit ids, scoped to a project when given. */
export function resolveJobRef(ref, { projectId, predicate } = {}) {
  let jobs = listJobs();
  if (projectId) jobs = jobs.filter((j) => j.project_id === projectId);
  if (predicate) jobs = jobs.filter(predicate);
  if (!ref || ref === "latest" || ref === "last") {
    if (!jobs.length) throw new Error("no matching jobs");
    return jobs[0];
  }
  const exact = jobs.find((j) => j.job_id === ref) ?? listJobs().find((j) => j.job_id === ref);
  if (exact && predicate && !predicate(exact)) throw new Error(`job ${exact.job_id} cannot be used for this (status: ${exact.status})${TERMINAL.has(exact.status) ? "" : "; wait for it to finish or cancel it first"}`);
  if (exact) return exact;
  const matches = jobs.filter((j) => j.job_id.startsWith(ref));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`ambiguous job id prefix "${ref}": ${matches.map((j) => j.job_id).join(", ")}`);
  throw new Error(`job not found: ${ref}`);
}
