import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { src, tmpDir, rmrf, mode, isolateHome, sleep } from "../helpers.mjs";

const { writeFileAtomic, writeJsonAtomic, readJson, withLock, ensurePrivateDir, qwenHome, pidAlive } = await src("utils/fs.mjs");

let root, outside, home;
before(() => {
  home = isolateHome();
  root = tmpDir("qwen-root-");
  outside = tmpDir("qwen-outside-");
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.js"), "x");
  fs.writeFileSync(path.join(outside, "secret"), "s");
});
after(() => { rmrf(root); rmrf(outside); home.restore(); });

describe("qwenHome", () => {
  test("honours QWEN_PLUGIN_HOME at call time", () => {
    assert.equal(qwenHome(), home.dir);
  });
});

describe("atomic writes", () => {
  test("writeFileAtomic creates 0600 file in 0700 dir, no tmp leftovers", () => {
    const dir = path.join(home.dir, "w", "nested");
    const file = path.join(dir, "f.txt");
    writeFileAtomic(file, "one");
    writeFileAtomic(file, "two");
    assert.equal(fs.readFileSync(file, "utf8"), "two");
    assert.equal(mode(file), 0o600);
    assert.equal(mode(dir), 0o700);
    assert.deepEqual(fs.readdirSync(dir), ["f.txt"]);
  });

  test("writeJsonAtomic / readJson round trip, fallback on ENOENT, throws on garbage", () => {
    const file = path.join(home.dir, "j.json");
    writeJsonAtomic(file, { a: [1, "二"] });
    assert.deepEqual(readJson(file), { a: [1, "二"] });
    assert.equal(readJson(path.join(home.dir, "missing.json"), "fb"), "fb");
    fs.writeFileSync(file, "{bad");
    assert.throws(() => readJson(file), /cannot parse/);
  });

  test("ensurePrivateDir refuses a symlinked state directory", () => {
    const target = tmpDir("qwen-target-");
    const link = path.join(home.dir, "symlinked-state");
    fs.symlinkSync(target, link);
    assert.throws(() => ensurePrivateDir(link), /symlinked/);
    rmrf(target);
  });
});

describe("withLock", () => {
  test("serialises concurrent critical sections", async () => {
    const lock = path.join(home.dir, "locks", "mutex");
    let inside = 0;
    let maxInside = 0;
    const order = [];
    const work = (i) => withLock(lock, async () => {
      inside++;
      maxInside = Math.max(maxInside, inside);
      await sleep(15);
      order.push(i);
      inside--;
      return i;
    });
    const results = await Promise.all([0, 1, 2, 3, 4].map(work));
    assert.deepEqual(results, [0, 1, 2, 3, 4]);
    assert.equal(maxInside, 1);
    assert.equal(order.length, 5);
    assert.ok(!fs.existsSync(lock), "lock released");
  });

  test("lock is released when fn throws", async () => {
    const lock = path.join(home.dir, "locks", "throws");
    await assert.rejects(withLock(lock, async () => { throw new Error("boom"); }), /boom/);
    assert.ok(!fs.existsSync(lock));
  });

  test("lock held by a dead pid is broken", async () => {
    const lock = path.join(home.dir, "locks", "deadpid");
    const child = spawnSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" });
    const deadPid = Number(child.stdout.trim());
    assert.equal(pidAlive(deadPid), false);
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, "owner"), String(deadPid));
    const v = await withLock(lock, async () => "got it", { timeoutMs: 2000 });
    assert.equal(v, "got it");
  });

  test("lock older than staleMs is broken even if owner is alive", async () => {
    const lock = path.join(home.dir, "locks", "old");
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, "owner"), String(process.pid));
    const past = new Date(Date.now() - 120000);
    fs.utimesSync(lock, past, past);
    const v = await withLock(lock, async () => "stale broken", { timeoutMs: 2000, staleMs: 60000 });
    assert.equal(v, "stale broken");
  });

  test("a fresh lock held by a live pid times out", async () => {
    const lock = path.join(home.dir, "locks", "live");
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, "owner"), String(process.pid));
    await assert.rejects(withLock(lock, async () => "nope", { timeoutMs: 300 }), /timed out waiting for lock/);
    assert.ok(fs.existsSync(lock), "foreign lock not removed");
    rmrf(lock);
  });
});

describe("pidAlive", () => {
  test("current pid alive, junk pids not", () => {
    assert.equal(pidAlive(process.pid), true);
    for (const p of [0, 1, -5, 1.5, NaN, "123"]) assert.equal(pidAlive(p), false);
  });
});
