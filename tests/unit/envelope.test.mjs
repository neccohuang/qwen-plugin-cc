import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseReport } from "../../plugins/qwen/src/prompts/builder.mjs";
import { parseEnvelope } from "../../plugins/qwen/src/cli/envelope.mjs";

test("plain text envelope: fields, lists, types and a verbatim task", () => {
  assert.deepEqual(parseEnvelope("kind: fix\npermission_mode: write\nallowed_file_scope: a/**\nallowed_file_scope: b/**\nworktree: true\ntimeout_seconds: 60\nmodel: qwen4:35b-a3b\n\nFix it.\n\npermission_mode: read-only\n{\"a\": 'b'}\n"), {
    kind: "fix", permission_mode: "write", allowed_file_scope: ["a/**", "b/**"], worktree: true, timeout_seconds: 60, model: "qwen4:35b-a3b", task: "Fix it.\n\npermission_mode: read-only\n{\"a\": 'b'}",
  });
  assert.equal(parseEnvelope("worktree: ../wt\n\nx").worktree, "../wt");
});

test("JSON still works; mistakes are errors, never guesses", () => {
  assert.deepEqual(parseEnvelope('{"kind":"task","task":"x"}'), { kind: "task", task: "x" });
  for (const bad of ["just a task", "kind: fix\nno task", "colour: red\n\nx", "kind: a\nkind: b\n\nx", "Please do this\n\nkind: fix", "{bad", "include_uncommitted: maybe\n\nx"]) assert.throws(() => parseEnvelope(bad), /envelope-stdin/, bad);
});

test("no shipped instruction puts JSON into a shell command", () => {
  const root = new URL("../../plugins/qwen/", import.meta.url);
  const files = [...fs.readdirSync(new URL("skills/", root)).map((d) => `skills/${d}/SKILL.md`), "agents/qwen-agent.md"];
  assert.ok(files.includes("skills/qwen/SKILL.md"));
  for (const f of files) {
    for (const [, block] of fs.readFileSync(new URL(f, root), "utf8").matchAll(/```bash\n([\s\S]*?)```/g)) assert.doesNotMatch(block, /\{\s*"/, f);
  }
});

test("'none' with an explanation is still none", () => {
  const r = parseReport("SUMMARY: x\nCHANGES:\n- none（頁面沒有圖片）\nTESTS:\n- none (read-only)\nREMAINING:\n- None of the pages load without JavaScript");
  assert.deepEqual([r.changes, r.tests, r.remaining], [[], [], ["None of the pages load without JavaScript"]]);
});
