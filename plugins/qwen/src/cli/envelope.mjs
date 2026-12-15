// @ts-check
// Delegation envelope on stdin. Besides JSON it can be plain text:
//
//   kind: fix
//   permission_mode: write
//   allowed_file_scope: src/**
//
//   The task, in any number of lines.
//
// Claude Code stops commands that contain JSON (braces next to quotes) for
// confirmation, so plain text is what the skills and the subagent use.

const LISTS = new Set(["allowed_file_scope", "acceptance_criteria", "test_requirements", "allow_domains"]);
const NUMBERS = new Set(["timeout_seconds", "max_turns"]);
const BOOLEANS = new Set(["worktree", "include_uncommitted"]); // worktree may also be a path
const TEXT = new Set(["kind", "permission_mode", "coding_standards", "architecture_constraints", "model", "effort", "return_mode", "out", "base", "login"]);

/** @param {string} raw @returns {Record<string, any>} */
export function parseEnvelope(raw) {
  const text = raw.replace(/\r\n/g, "\n").trim();
  if (text.startsWith("{")) {
    let v;
    try {
      v = JSON.parse(text);
    } catch {
      throw new Error("--envelope-stdin: the JSON object on stdin is not valid");
    }
    return v;
  }
  /** @type {Record<string, any>} */
  const out = {};
  // Fields end at the first blank line; nothing in the task can set a field.
  const end = text.search(/\n[ \t]*\n/);
  if (end === -1) throw new Error("--envelope-stdin expects fields (key: value), an empty line, and then the task");
  for (const line of text.slice(0, end).split("\n")) {
    const m = line.match(/^([a-z_]+):[ \t]*(.*?)[ \t]*$/);
    if (!m) throw new Error(`--envelope-stdin: not a "key: value" line: ${line.slice(0, 100)}`);
    const [, key, value] = m;
    if (!value) continue;
    if (LISTS.has(key)) (out[key] ??= []).push(value);
    else if (key in out) throw new Error(`--envelope-stdin: ${key} is given twice`);
    else if (NUMBERS.has(key)) out[key] = Number(value);
    else if (BOOLEANS.has(key)) out[key] = value === "true" ? true : value === "false" ? false : value;
    else if (TEXT.has(key)) out[key] = value;
    else throw new Error(`--envelope-stdin: unknown field "${key}"`);
  }
  if (out.include_uncommitted !== undefined && typeof out.include_uncommitted !== "boolean") throw new Error("--envelope-stdin: include_uncommitted must be true or false");
  out.task = text.slice(end).trim();
  return out;
}
