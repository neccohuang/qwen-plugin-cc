// @ts-check
// Argument parsing without ever invoking a shell.

/**
 * Split a raw argument string the way a POSIX shell would split words,
 * honouring single/double quotes and backslash escapes, but WITHOUT any
 * expansion ($VAR, $(...), globbing). Used for $ARGUMENTS passed via stdin.
 * @param {string} input
 * @returns {string[]}
 */
export function splitArgs(input) {
  const out = [];
  let cur = "";
  let inWord = false;
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < input.length && '"\\$`'.includes(input[i + 1])) cur += input[++i];
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      cur += input[++i];
      inWord = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inWord) out.push(cur);
      cur = "";
      inWord = false;
      continue;
    }
    cur += ch;
    inWord = true;
  }
  // An unterminated quote is treated literally rather than failing: the user's
  // natural-language task text frequently contains apostrophes.
  if (inWord || quote) out.push(cur);
  return out;
}

/**
 * @typedef {{ type: "boolean" } | { type: "string" } | { type: "number" } | { type: "list" }} FlagSpec
 */

/**
 * Parse flags. Flags may appear anywhere until a bare `--`; every other token
 * becomes positional text. Unknown `--flags` are kept as positional text so a
 * task description like "explain --foo option" is not mangled.
 * @param {string[]} tokens
 * @param {Record<string, FlagSpec>} spec  keys without leading dashes
 * @param {Record<string,string>} [aliases]
 */
export function parseFlags(tokens, spec, aliases = {}) {
  /** @type {Record<string, any>} */
  const flags = {};
  const positional = [];
  const errors = [];
  let passthrough = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (passthrough) {
      positional.push(tok);
      continue;
    }
    if (tok === "--") {
      passthrough = true;
      continue;
    }
    if (!tok.startsWith("--") && !(tok.startsWith("-") && tok.length === 2 && aliases[tok.slice(1)])) {
      positional.push(tok);
      continue;
    }
    let name = tok.startsWith("--") ? tok.slice(2) : aliases[tok.slice(1)];
    let inline = null;
    const eq = name.indexOf("=");
    if (eq !== -1) {
      inline = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (aliases[name]) name = aliases[name];
    const s = spec[name];
    if (!s) {
      positional.push(tok);
      continue;
    }
    if (s.type === "boolean") {
      flags[name] = inline === null ? true : !/^(false|0|no|off)$/i.test(inline);
      continue;
    }
    const value = inline !== null ? inline : tokens[i + 1];
    if (inline === null) i++;
    if (value === undefined) {
      errors.push(`--${name} requires a value`);
      continue;
    }
    if (s.type === "number") {
      const n = Number(value);
      if (String(value).trim() === "" || !Number.isFinite(n)) errors.push(`--${name} expects a number, got "${value}"`);
      else flags[name] = n;
    } else if (s.type === "list") {
      (flags[name] ||= []).push(value);
    } else {
      flags[name] = value;
    }
  }
  return { flags, positional, errors };
}

/**
 * Split "<flags> <free text>" for commands that take natural language. Only
 * flags BEFORE the text count: prose that merely mentions `--write` must never
 * grant write access. The text is returned verbatim (quotes, newlines, ...).
 * @param {string} raw
 * @param {Record<string, FlagSpec>} spec
 * @returns {{ flagTokens: string[], text: string, ignored: string[] }}
 */
export function splitFlagsAndText(raw, spec) {
  const flagTokens = [];
  let rest = raw.trimStart();
  for (;;) {
    const m = rest.match(/^--([a-z-]+)(=)?/);
    if (!m || !spec[m[1]] || !/^(\s|$|=)/.test(rest.slice(2 + m[1].length))) break;
    flagTokens.push(`--${m[1]}`);
    rest = rest.slice(m[0].length);
    if (!m[2]) rest = rest.trimStart();
    if (spec[m[1]].type === "boolean" && !m[2]) continue;
    const v = rest.match(/^(?:"([^"]*)"|'([^']*)'|(\S+))/);
    if (!v) break;
    const value = v[1] ?? v[2] ?? v[3];
    if (m[2]) flagTokens[flagTokens.length - 1] += `=${value}`;
    else flagTokens.push(value);
    rest = rest.slice(v[0].length).trimStart();
  }
  if (/^--\s/.test(rest)) rest = rest.slice(2).trimStart();
  const ignored = [...rest.matchAll(/(?:^|\s)--([a-z-]+)(?=\s|=|$)/g)].map((m) => m[1]).filter((n) => spec[n]).map((n) => `--${n}`);
  return { flagTokens, text: rest.trimEnd(), ignored: [...new Set(ignored)] };
}
