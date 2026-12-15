import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { src, isolateHome, rmrf, mode } from "../helpers.mjs";

const store = await src("jobs/store.mjs");
const { processIdentity } = await src("jobs/process.mjs");
const { registerSecret, clearSecrets } = await src("security/redact.mjs");

let home;
before(() => { home = isolateHome(); });
after(() => home.restore());
beforeEach(() => rmrf(path.join(home.dir, "jobs")));

let seq = 0;
/** Unique valid id with a controllable sort prefix. */
function id(prefix = "aaaaaa") {
  return `job-${prefix}-${(seq++ % 0xffff).toString(16).padStart(4, "0")}`;
}
const iso = (offsetMs) => new Date(Date.now() + offsetMs).toISOString();

function liveWorker() {
  const ident = processIdentity(process.pid);
  return { pid: process.pid, started: ident.started, marker: ident.command.slice(0, 30) };
}
function deadWorker() {
  const r = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
  return { pid: Number(r.stdout.trim()), started: "Mon Jan  1 00:00:00 2024", marker: "qwen-worker" };
}

describe("ids", () => {
  test("newJobId matches JOB_ID_RE and is unique", () => {
    const ids = new Set();
    for (let i = 0; i < 200; i++) {
      const j = store.newJobId();
      assert.match(j, store.JOB_ID_RE);
      ids.add(j);
    }
    assert.ok(ids.size > 190);
  });

  test("jobDir rejects ids that could escape the jobs dir", () => {
    for (const bad of ["../x", "job-abc/../../x", "job-ABCDEF-0000", "job-abcdef-000g", "", "latest"]) {
      assert.throws(() => store.jobDir(bad), /invalid job id/, bad);
    }
    assert.equal(store.jobDir("job-abcdef-0a0b"), path.join(home.dir, "jobs", "job-abcdef-0a0b"));
  });
});

describe("create/read/update", () => {
  test("createJob writes private job.json with defaults; readJob returns it", () => {
    const j = id();
    const job = store.createJob({ job_id: j, kind: "task", project_id: "p1" });
    assert.equal(job.status, "queued");
    assert.equal(job.started_at, null);
    const file = path.join(home.dir, "jobs", j, "job.json");
    assert.equal(mode(file), 0o600);
    assert.equal(mode(path.dirname(file)), 0o700);
    assert.equal(mode(path.join(home.dir, "jobs")), 0o700);
    assert.deepEqual(store.readJob(j), job);
  });

  test("readJob of unknown id throws", () => {
    assert.throws(() => store.readJob("job-zzzzzz-0000"), /job not found/);
  });

  test("updateJob merges a patch or a function result and stamps updated_at", async () => {
    const j = id();
    store.createJob({ job_id: j, kind: "task" });
    const a = await store.updateJob(j, { status: "running" });
    assert.equal(a.status, "running");
    assert.ok(a.updated_at);
    const b = await store.updateJob(j, (cur) => ({ note: `was ${cur.status}` }));
    assert.equal(b.note, "was running");
    assert.equal(store.readJob(j).note, "was running");
  });

  test("concurrent updates are serialised (no lost update)", async () => {
    const j = id();
    store.createJob({ job_id: j, kind: "task", counter: 0 });
    await Promise.all(Array.from({ length: 10 }, () => store.updateJob(j, (cur) => ({ counter: cur.counter + 1 }))));
    assert.equal(store.readJob(j).counter, 10);
  });

  test("events and job files are redacted and private", () => {
    const j = id();
    store.createJob({ job_id: j, kind: "task" });
    store.appendEvent(j, { type: "text", text: "Authorization: Bearer leak123" });
    store.appendEvent(j, { type: "text", text: "two" });
    const ev = store.readEvents(j);
    assert.equal(ev.length, 2);
    assert.equal(ev[0].text, "Authorization: Bearer [REDACTED]");
    assert.equal(store.readEvents(j, { tail: 1 })[0].text, "two");
    const f = store.writeJobFile(j, "stderr.log", "ANTHROPIC_AUTH_TOKEN=abc123 boom");
    assert.equal(mode(f), 0o600);
    assert.equal(store.readJobFile(j, "stderr.log"), "ANTHROPIC_AUTH_TOKEN=[REDACTED] boom");
    assert.equal(store.readJobFile(j, "missing.txt"), null);
    assert.deepEqual(store.readEvents(id()), []);
  });
});

describe("secret redaction in job.json", () => {
  after(() => clearSecrets());
  test("registered secrets and token shapes never reach disk", async () => {
    registerSecret("gw-super-secret-key-9876");
    const j = id();
    store.createJob({ job_id: j, kind: "task", task: "use gw-super-secret-key-9876 and sk-ABCDEFGHIJKLMNOPQRSTUV", gateway: "https://u:p@gw.example.com" });
    await store.updateJob(j, { error: "401 with key gw-super-secret-key-9876" });
    const raw = fs.readFileSync(path.join(home.dir, "jobs", j, "job.json"), "utf8");
    for (const s of ["gw-super-secret-key-9876", "sk-ABCDEFGHIJKLMNOPQRSTUV", "u:p@"]) assert.ok(!raw.includes(s), `${s} leaked`);
    assert.ok(raw.includes("[REDACTED]"));
  });
});

describe("listJobs / resolveJobRef", () => {
  function seed() {
    const ids = { old: "job-aaaaaa-0001", mid: "job-aaabbb-0002", new: "job-cccccc-0003", other: "job-dddddd-0004" };
    store.createJob({ job_id: ids.old, project_id: "p1", status: "completed", created_at: iso(-3000) });
    store.createJob({ job_id: ids.mid, project_id: "p1", status: "failed", created_at: iso(-2000) });
    store.createJob({ job_id: ids.new, project_id: "p1", status: "completed", created_at: iso(-1000) });
    store.createJob({ job_id: ids.other, project_id: "p2", status: "completed", created_at: iso(0) });
    fs.mkdirSync(path.join(home.dir, "jobs", "not-a-job"));
    return ids;
  }

  test("listJobs is newest first and ignores foreign dirs", () => {
    const ids = seed();
    assert.deepEqual(store.listJobs().map((j) => j.job_id), [ids.other, ids.new, ids.mid, ids.old]);
  });

  test("latest / last, scoped by project and predicate", () => {
    const ids = seed();
    assert.equal(store.resolveJobRef("latest").job_id, ids.other);
    assert.equal(store.resolveJobRef(undefined, { projectId: "p1" }).job_id, ids.new);
    assert.equal(store.resolveJobRef("last", { projectId: "p1", predicate: (j) => j.status === "failed" }).job_id, ids.mid);
    assert.throws(() => store.resolveJobRef("latest", { projectId: "nope" }), /no matching jobs/);
  });

  test("exact id, unique prefix, ambiguous prefix, unknown", () => {
    const ids = seed();
    assert.equal(store.resolveJobRef(ids.mid).job_id, ids.mid);
    assert.equal(store.resolveJobRef("job-aaab").job_id, ids.mid);
    assert.equal(store.resolveJobRef("job-c", { projectId: "p1" }).job_id, ids.new);
    assert.throws(() => store.resolveJobRef("job-aaa"), /ambiguous job id prefix "job-aaa"/);
    assert.throws(() => store.resolveJobRef("job-zzz"), /job not found/);
    // exact id from another project is still resolvable
    assert.equal(store.resolveJobRef(ids.other, { projectId: "p1" }).job_id, ids.other);
    // prefix is scoped
    assert.throws(() => store.resolveJobRef("job-ddd", { projectId: "p1" }), /job not found/);
  });
});

describe("reconcile", () => {
  test("running job with a dead or unknown worker becomes interrupted; live worker untouched", async () => {
    const dead = id("dead00");
    const bogus = id("bogus0");
    const live = id("live00");
    const old = id("oldq00");
    const fresh = id("freshq");
    const done = id("done00");
    store.createJob({ job_id: dead, status: "running", worker: deadWorker() });
    store.createJob({ job_id: bogus, status: "running", worker: { ...liveWorker(), started: "Mon Jan  1 00:00:00 2024" } });
    store.createJob({ job_id: live, status: "running", worker: liveWorker() });
    store.createJob({ job_id: old, status: "queued", created_at: iso(-60000) });
    store.createJob({ job_id: fresh, status: "queued" });
    store.createJob({ job_id: done, status: "completed", worker: deadWorker() });
    const changed = await store.reconcile();
    assert.deepEqual(changed.sort(), [bogus, dead, old].sort());
    for (const j of [dead, bogus, old]) {
      const job = store.readJob(j);
      assert.equal(job.status, "interrupted", j);
      assert.ok(job.finished_at);
      assert.match(job.error, /no longer running/);
    }
    assert.equal(store.readJob(live).status, "running");
    assert.equal(store.readJob(fresh).status, "queued");
    assert.equal(store.readJob(done).status, "completed");
  });
});

describe("tryAcquireSlot", () => {
  test("respects max concurrency", async () => {
    const r1 = id();
    store.createJob({ job_id: r1, status: "running", worker: liveWorker(), created_at: iso(-500) });
    const q = id();
    store.createJob({ job_id: q, status: "queued", created_at: iso(-100) });
    assert.equal(await store.tryAcquireSlot(q, 1), false);
    assert.equal(store.readJob(q).status, "queued");
    assert.equal(await store.tryAcquireSlot(q, 2), true);
    const job = store.readJob(q);
    assert.equal(job.status, "running");
    assert.ok(job.started_at);
  });

  test("FIFO: a younger queued job cannot jump ahead of an older one", async () => {
    const older = id();
    const younger = id();
    store.createJob({ job_id: older, status: "queued", created_at: iso(-300) });
    store.createJob({ job_id: younger, status: "queued", created_at: iso(-200) });
    assert.equal(await store.tryAcquireSlot(younger, 1), false);
    assert.equal(await store.tryAcquireSlot(older, 1), true);
    // older is now running (no worker but it's fresh) -> younger still blocked at max 1
    assert.equal(await store.tryAcquireSlot(younger, 1), false);
    assert.equal(await store.tryAcquireSlot(younger, 2), true);
  });

  test("non-queued job is never (re)started", async () => {
    const j = id();
    store.createJob({ job_id: j, status: "cancelled" });
    assert.equal(await store.tryAcquireSlot(j, 5), false);
    assert.equal(store.readJob(j).status, "cancelled");
  });

  test("concurrent acquisitions never exceed max", async () => {
    const ids = Array.from({ length: 6 }, (_, i) => {
      const j = id();
      store.createJob({ job_id: j, status: "queued", created_at: iso(-1000 + i) });
      return j;
    });
    const got = await Promise.all(ids.map((j) => store.tryAcquireSlot(j, 2)));
    assert.equal(got.filter(Boolean).length, 2);
    assert.deepEqual(got, [true, true, false, false, false, false]);
  });
});

describe("pruneHistory", () => {
  test("keeps the newest 200 finished jobs and all active ones", () => {
    for (let i = 0; i < 203; i++) store.createJob({ job_id: `job-prune${String(i).padStart(3, "0")}-0000`, status: "completed", created_at: iso(-100000 + i) });
    const active = id();
    store.createJob({ job_id: active, status: "queued", created_at: iso(-999999) });
    store.pruneHistory();
    const left = store.listJobs();
    assert.equal(left.filter((j) => j.status === "completed").length, 200);
    assert.ok(left.some((j) => j.job_id === active));
    assert.ok(!left.some((j) => j.job_id === "job-prune000-0000"));
  });
});
