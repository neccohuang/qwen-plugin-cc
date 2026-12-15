import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { src, waitFor, sleep } from "../helpers.mjs";

const { processIdentity, isSameProcess, terminateVerified, descendants } = await src("jobs/process.mjs");
const { pidAlive } = await src("utils/fs.mjs");

const children = [];
after(() => {
  for (const c of children) {
    try { process.kill(-c.pid, "SIGKILL"); } catch {}
    try { process.kill(c.pid, "SIGKILL"); } catch {}
  }
});

/** Detached node process (own process group) that idles forever, tagged with a unique marker. */
async function spawnTagged({ withGrandchild = false } = {}) {
  const marker = `qwen-test-marker-${randomBytes(6).toString("hex")}`;
  const code = withGrandchild
    ? `const { spawn } = require("node:child_process"); spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "${marker}-gc"], { stdio: "ignore" }); setInterval(()=>{},1000)`
    : "setInterval(()=>{},1000)";
  const child = spawn(process.execPath, ["-e", code, marker], { detached: true, stdio: "ignore" });
  children.push(child);
  const id = await waitFor(() => {
    const i = processIdentity(child.pid);
    return i && i.command.includes(marker) ? i : null;
  });
  if (withGrandchild) await waitFor(() => descendants(child.pid).length > 0);
  return { child, marker, rec: { pid: child.pid, started: id.started, marker } };
}

describe("processIdentity", () => {
  test("current pid", () => {
    const id = processIdentity(process.pid);
    assert.equal(id.pid, process.pid);
    assert.match(id.started, /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \d{4}$/);
    assert.ok(id.command.includes("node"), id.command);
    assert.equal(processIdentity(process.pid).started, id.started, "stable");
  });

  test("invalid pids -> null", () => {
    for (const p of [0, 1, -1, 1.5, "12", null]) assert.equal(processIdentity(p), null);
  });
});

describe("isSameProcess", () => {
  const me = () => {
    const id = processIdentity(process.pid);
    return { pid: process.pid, started: id.started, marker: id.command.slice(0, 20) };
  };
  test("true for exact identity", () => assert.equal(isSameProcess(me()), true));
  test("false for wrong start time", () => assert.equal(isSameProcess({ ...me(), started: "Mon Jan  1 00:00:00 2024" }), false));
  test("false for wrong marker", () => assert.equal(isSameProcess({ ...me(), marker: "definitely-not-in-the-command-line" }), false));
  test("false for missing record / dead pid", () => {
    assert.equal(isSameProcess(null), false);
    assert.equal(isSameProcess(undefined), false);
    assert.equal(isSameProcess({ pid: 2 ** 22 + 12345, started: "x", marker: "y" }), false);
  });
});

describe("terminateVerified", () => {
  test("refuses when identity mismatches and leaves the process alive", async () => {
    const { child, rec } = await spawnTagged();
    const r1 = await terminateVerified({ ...rec, marker: "some-other-program" }, { graceMs: 200 });
    assert.equal(r1.delivered, false);
    const r2 = await terminateVerified({ ...rec, started: "Mon Jan  1 00:00:00 2024" }, { graceMs: 200 });
    assert.equal(r2.delivered, false);
    await sleep(100);
    assert.equal(pidAlive(child.pid), true);
  });

  test("kills a verified detached process group including its descendants", async () => {
    const { child, rec } = await spawnTagged({ withGrandchild: true });
    const kids = descendants(child.pid);
    assert.ok(kids.length >= 1);
    const exited = new Promise((r) => child.once("exit", (code, signal) => r(signal)));
    const r = await terminateVerified(rec, { graceMs: 3000 });
    assert.equal(r.delivered, true);
    assert.ok(r.killedDescendants >= 1);
    assert.equal(r.forced, undefined);
    assert.equal(await exited, "SIGTERM");
    for (const k of kids) await waitFor(() => !pidAlive(k), { timeoutMs: 3000 });
  });

  test("escalates to SIGKILL when SIGTERM is ignored", async () => {
    const marker = `qwen-test-stubborn-${randomBytes(6).toString("hex")}`;
    const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(()=>{},1000); console.log('ready')", marker], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const ready = new Promise((r) => child.stdout.once("data", r));
    children.push(child);
    const id = await waitFor(() => {
      const i = processIdentity(child.pid);
      return i && i.command.includes(marker) ? i : null;
    });
    await ready; // the SIGTERM handler is installed
    const exited = new Promise((r) => child.once("exit", (code, signal) => r(signal)));
    const r = await terminateVerified({ pid: child.pid, started: id.started, marker }, { graceMs: 400 });
    assert.equal(r.delivered, true);
    assert.equal(await exited, "SIGKILL");
  });

  test("already-exited process -> not delivered", async () => {
    const { child, rec } = await spawnTagged();
    const exited = new Promise((r) => child.once("exit", r));
    process.kill(-child.pid, "SIGKILL");
    await exited;
    assert.equal((await terminateVerified(rec, { graceMs: 100 })).delivered, false);
  });
});
