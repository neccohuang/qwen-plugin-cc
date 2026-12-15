// @ts-check
// Process identity and termination. A PID alone is never trusted: before
// signalling we confirm the process still has the same start time and command
// marker we recorded, so a recycled PID belonging to another program is never
// killed.
import os from "node:os";
import { spawnSync } from "node:child_process";
import { pidAlive } from "../utils/fs.mjs";

/** @returns {{ pid:number, started:string, command:string } | null} */
export function processIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const r = spawnSync("ps", ["-o", "lstart=", "-o", "command=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
  if (r.status !== 0 || !r.stdout.trim()) return null;
  const line = r.stdout.trim();
  // lstart is a fixed 24-char date like "Mon Dec 15 10:55:01 2026"
  const started = line.slice(0, 24).trim();
  const command = line.slice(24).trim();
  return { pid, started, command };
}

/**
 * @param {{pid:number, started:string, marker:string} | null | undefined} rec
 */
export function isSameProcess(rec) {
  if (!rec || !pidAlive(rec.pid)) return false;
  const id = processIdentity(rec.pid);
  if (!id) return false;
  return id.started === rec.started && id.command.includes(rec.marker);
}

/** All descendants of pid (depth-first), from a single `ps` snapshot. */
export function descendants(pid) {
  const r = spawnSync("ps", ["-A", "-o", "pid=", "-o", "ppid="], { encoding: "utf8" });
  if (r.status !== 0) return [];
  const children = new Map();
  for (const line of r.stdout.split("\n")) {
    const [p, pp] = line.trim().split(/\s+/).map(Number);
    if (!p) continue;
    if (!children.has(pp)) children.set(pp, []);
    children.get(pp).push(p);
  }
  const out = [];
  const stack = [...(children.get(pid) ?? [])];
  while (stack.length) {
    const p = stack.pop();
    out.push(p);
    stack.push(...(children.get(p) ?? []));
  }
  return out;
}

function trySignal(target, sig) {
  try {
    process.kill(target, sig);
    return true;
  } catch {
    return false;
  }
}

/** @typedef {{ pid:number, started:string, command:string }} Identity */

/** @param {Identity} id */
export function sameIdentity(id) {
  return pidAlive(id.pid) && processIdentity(id.pid)?.started === id.started;
}

/**
 * SIGTERM, then SIGKILL after graceMs. Identities are re-checked before every
 * signal, so a PID recycled in the meantime is never hit.
 * @param {Identity[]} ids
 * @returns {Promise<boolean>} true when all of them are gone
 */
export async function terminateIdentities(ids, graceMs) {
  for (const id of ids) if (sameIdentity(id)) trySignal(id.pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && ids.some(sameIdentity)) await new Promise((r) => setTimeout(r, 150));
  for (const id of ids) if (sameIdentity(id)) trySignal(id.pid, "SIGKILL");
  for (let i = 0; i < 10 && ids.some(sameIdentity); i++) await new Promise((r) => setTimeout(r, 100));
  return !ids.some(sameIdentity);
}

/** @param {number[]} pids */
function identities(pids) {
  return /** @type {Identity[]} */ (pids.map(processIdentity).filter(Boolean));
}

/** Identities of everything running below a process right now. */
export function descendantIdentities(pid) {
  return identities(descendants(pid));
}

/** Terminate a child of this process and everything below it. */
export function terminateTree(pid, { graceMs = 5000 } = {}) {
  // Captured before signalling, so re-parented orphans are still reached.
  return terminateIdentities(identities([pid, ...descendants(pid)]), graceMs);
}

/**
 * Terminate a verified job worker and all of its descendants.
 * @param {{pid:number, started:string, marker:string}} rec
 */
export async function terminateVerified(rec, { graceMs = 8000 } = {}) {
  if (!isSameProcess(rec)) return { delivered: false, reason: "process not running or identity mismatch (not killed)" };
  const tree = identities(descendants(rec.pid));
  const self = /** @type {Identity} */ (processIdentity(rec.pid));
  const gone = await terminateIdentities([self, ...tree], graceMs);
  return { delivered: true, killedDescendants: tree.length, forced: gone ? undefined : "still alive" };
}

/**
 * True when the process provably belongs to the job: its command line carries
 * one of the job's unique ids, or its environment has our job id.
 * @param {number} pid @param {string[]} markers
 */
function belongsToJob(pid, markers) {
  const cmd = processIdentity(pid)?.command ?? "";
  if (markers.some((m) => cmd.includes(m))) return true;
  // Compared in memory only; the environment is never logged.
  const r = process.platform === "linux"
    ? spawnSync("cat", [`/proc/${pid}/environ`], { encoding: "utf8" })
    : spawnSync("ps", ["-E", "-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 && markers.some((m) => r.stdout.includes(`QWEN_PLUGIN_JOB_ID=${m}`));
}

/**
 * After a worker died without cleaning up, stop what is left of its process
 * group. Process and group ids are recycled (always after a reboot), so only
 * members that provably belong to the job, and their children, are signalled.
 * @param {{pid:number, started:string}} rec
 * @param {string[]} markers unique ids of the job (job id, agent session id)
 * @returns {Promise<{ clean: boolean, unknown: Identity[] }>} clean: none of the
 *   provable processes is left. unknown: members that could not be attributed;
 *   they are never signalled, but may still be writing.
 */
export async function terminateOrphanGroup(rec, markers, { graceMs = 5000 } = {}) {
  const none = { clean: true, unknown: [] };
  if (pidAlive(rec.pid)) return none;
  // Nothing survives a reboot; whatever uses the group id now is unrelated.
  const bootedAt = Date.now() - os.uptime() * 1000;
  if (Date.parse(rec.started) < bootedAt - 5000) return none;
  const r = spawnSync("ps", ["-A", "-o", "pid=", "-o", "pgid="], { encoding: "utf8" });
  if (r.status !== 0) return { clean: false, unknown: [] };
  const members = r.stdout.split("\n").map((l) => l.trim().split(/\s+/).map(Number)).filter(([, g]) => g === rec.pid).map(([p]) => p);
  const own = members.filter((p) => belongsToJob(p, markers));
  const all = new Set(own.flatMap((p) => [p, ...descendants(p)]));
  const clean = await terminateIdentities(identities([...all]), graceMs);
  return { clean, unknown: identities(members.filter((p) => !all.has(p))) };
}
