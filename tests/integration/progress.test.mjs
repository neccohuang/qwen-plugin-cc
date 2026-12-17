// The progress row inside Claude Code's own plugin test host. No model, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const supported = spawnSync("claude", ["plugin", "test", "--help"], { encoding: "utf8" });
const skip = supported.status === 0 && /Run a mod's tests/.test(supported.stdout) ? false : "claude plugin test not available";

test("progress row: hooks module loads, shows jobs and clears", { skip }, () => {
  // A copy: test files must not ship with the plugin.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qwen-progress-"));
  try {
    fs.cpSync(path.join(ROOT, "plugins/qwen"), dir, { recursive: true });
    fs.copyFileSync(path.join(ROOT, "tests/fixtures/progress-hook.test.tsx"), path.join(dir, "hooks/progress.test.tsx"));
    const r = spawnSync("claude", ["plugin", "test", dir], { encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
