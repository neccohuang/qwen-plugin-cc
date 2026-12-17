// @ts-check
// Live progress of a session's active jobs, for the row above the prompt
// (hooks/progress.mjs). Shows what kind of step runs, never model text,
// commands or tool output.
import fs from "node:fs";
import path from "node:path";
import { qwenHome, readJson } from "../utils/fs.mjs";
import { ACTIVE, JOB_ID_RE, TERMINAL } from "./store.mjs";
import { isSameProcess } from "./process.mjs";
import { jobElapsed } from "../cli/render.mjs";

const TAIL_BYTES = 32768;
const WORKER_CHECK_MS = 5000;
const FILE_STEPS = { Read: "reading", Edit: "editing", MultiEdit: "editing", Write: "writing", NotebookEdit: "editing" };

/** A file name as one short, printable piece of text: the model chose it. */
function fileName(/** @type {unknown} */ p) {
  const base = typeof p === "string" ? path.basename(p).replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "") : "";
  return base.length > 40 ? `${base.slice(0, 39)}…` : base;
}

/**
 * What a job is doing now, in a few words.
 * @param {any} job
 * @param {any[]} events oldest first
 */
export function describeActivity(job, events) {
  if (job.status === "queued") return "waiting to start";
  if (job.return_mode === "local") return "working";
  const e = events.at(-1);
  if (e?.type === "progress") return e.phase === "thinking" ? "thinking" : e.phase === "answering" ? "answering" : "writing";
  if (e?.type === "text") return "answering";
  if (e?.type === "tool_use") {
    const name = String(e.name ?? "");
    const step = Object.hasOwn(FILE_STEPS, name) ? FILE_STEPS[/** @type {keyof typeof FILE_STEPS} */ (name)] : null;
    if (step) return `${step} ${fileName(e.input?.file_path ?? e.input?.notebook_path)}`.trim();
    if (name === "Bash") return "running a command";
    if (name === "Grep" || name === "Glob") return "searching";
    if (name.startsWith("mcp__")) return "working on the web";
    return "working";
  }
  return "waiting for the model";
}

/** Last events of a job, without reading a long log from the start. */
function tailEvents(/** @type {string} */ file) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const { size } = fs.fstatSync(fd);
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const out = [];
    for (const line of buf.toString("utf8").split("\n")) {
      try {
        out.push(JSON.parse(line));
      } catch {} // cut off at either end
    }
    return out;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Returns a function that lists the active jobs of a session, oldest first.
 * Read-only: it creates nothing and changes no job.
 * @param {string} sessionId
 */
export function progressReader(sessionId) {
  const root = path.join(qwenHome(), "jobs");
  /** @type {Set<string>} jobs that can no longer become active here */
  const done = new Set();
  /** @type {Map<string, { at: number, alive: boolean }>} */
  const workers = new Map();

  const workerAlive = (/** @type {any} */ job) => {
    // The worker registers itself just after the record is created.
    if (!job.worker) return Date.now() - Date.parse(job.created_at) < 60000;
    const seen = workers.get(job.job_id);
    if (seen && Date.now() - seen.at < WORKER_CHECK_MS) return seen.alive;
    const alive = isSameProcess(job.worker);
    workers.set(job.job_id, { at: Date.now(), alive });
    return alive;
  };

  return () => {
    let names;
    try {
      names = fs.readdirSync(root);
    } catch {
      return []; // plugin never used
    }
    const jobs = [];
    for (const id of names) {
      if (done.has(id) || !JOB_ID_RE.test(id)) continue;
      const job = readJson(path.join(root, id, "job.json"), null);
      if (!job) continue;
      if (TERMINAL.has(job.status) || job.parent_session_id !== sessionId) done.add(id);
      else if (ACTIVE.has(job.status) && workerAlive(job)) jobs.push(job);
    }
    jobs.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    return jobs.map((job) => ({
      id: job.job_id,
      label: `Qwen ${job.kind} · ${describeActivity(job, tailEvents(path.join(root, job.job_id, "events.jsonl")))}`,
      elapsed: jobElapsed(job),
    }));
  };
}
