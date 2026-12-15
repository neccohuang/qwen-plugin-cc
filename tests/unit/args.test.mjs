import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { src } from "../helpers.mjs";

const { splitArgs, parseFlags } = await src("cli/args.mjs");

describe("splitArgs", () => {
  test("splits on whitespace and collapses runs", () => {
    assert.deepEqual(splitArgs("  a  b\tc\nd  "), ["a", "b", "c", "d"]);
    assert.deepEqual(splitArgs(""), []);
    assert.deepEqual(splitArgs("   "), []);
  });

  test("single quotes are literal (no escapes inside)", () => {
    assert.deepEqual(splitArgs(`'a b' 'c\\d'`), ["a b", "c\\d"]);
  });

  test("double quotes honour \\\" \\\\ \\$ \\` escapes only", () => {
    assert.deepEqual(splitArgs(`"say \\"hi\\"" "back\\\\slash" "\\n stays"`), ['say "hi"', "back\\slash", "\\n stays"]);
  });

  test("empty quoted strings produce empty words", () => {
    assert.deepEqual(splitArgs(`a "" ''`), ["a", "", ""]);
  });

  test("adjacent quoted/unquoted segments join into one word", () => {
    assert.deepEqual(splitArgs(`--model="qwen 4"x 'a'"b"c`), ["--model=qwen 4x", "abc"]);
  });

  test("backslash escapes outside quotes", () => {
    assert.deepEqual(splitArgs(`a\\ b c\\"d`), ["a b", 'c"d']);
  });

  test("trailing lone backslash is kept literally", () => {
    assert.deepEqual(splitArgs(`a \\`), ["a", "\\"]);
  });

  test("$(...), $VAR, backticks and globs are NOT expanded", () => {
    assert.deepEqual(splitArgs("echo $(rm -rf /) `whoami` $HOME *.js"), ["echo", "$(rm", "-rf", "/)", "`whoami`", "$HOME", "*.js"]);
    assert.deepEqual(splitArgs(`"$(id)" '\`id\`'`), ["$(id)", "`id`"]);
  });

  test("unterminated quote is kept literally instead of throwing", () => {
    assert.deepEqual(splitArgs(`fix the user's bug`), ["fix", "the", "users bug"]);
    assert.deepEqual(splitArgs(`say "hello world`), ["say", "hello world"]);
    assert.deepEqual(splitArgs(`'`), [""]);
  });

  test("unicode / Chinese text survives intact", () => {
    assert.deepEqual(splitArgs("修正 登入 錯誤 --model qwen4:35b-a3b"), ["修正", "登入", "錯誤", "--model", "qwen4:35b-a3b"]);
    assert.deepEqual(splitArgs(`"請 幫我 review" 🚀`), ["請 幫我 review", "🚀"]);
    // full-width space (U+3000) is whitespace for /\s/
    assert.deepEqual(splitArgs("甲　乙"), ["甲", "乙"]);
  });
});

describe("parseFlags", () => {
  const spec = {
    write: { type: "boolean" },
    background: { type: "boolean" },
    model: { type: "string" },
    "max-turns": { type: "number" },
    scope: { type: "list" },
  };

  test("booleans, strings, numbers, lists", () => {
    const r = parseFlags(["--write", "--model", "qwen4:35b-a3b", "--max-turns", "12", "--scope", "src/**", "--scope", "test/**", "do", "it"], spec);
    assert.deepEqual(r.flags, { write: true, model: "qwen4:35b-a3b", "max-turns": 12, scope: ["src/**", "test/**"] });
    assert.deepEqual(r.positional, ["do", "it"]);
    assert.deepEqual(r.errors, []);
  });

  test("--x=v inline values, including boolean false forms", () => {
    const r = parseFlags(["--model=a=b", "--max-turns=3", "--write=false", "--background=yes", "--scope=a/*"], spec);
    assert.deepEqual(r.flags, { model: "a=b", "max-turns": 3, write: false, background: true, scope: ["a/*"] });
    for (const f of ["false", "0", "no", "off", "OFF"]) assert.equal(parseFlags([`--write=${f}`], spec).flags.write, false);
  });

  test("flags can appear anywhere before --", () => {
    const r = parseFlags(["fix", "--write", "the", "bug"], spec);
    assert.equal(r.flags.write, true);
    assert.deepEqual(r.positional, ["fix", "the", "bug"]);
  });

  test("unknown --flags and single-dash tokens are kept as positional text", () => {
    const r = parseFlags(["explain", "--foo", "option", "-x", "--bar=1", "-"], spec);
    assert.deepEqual(r.flags, {});
    assert.deepEqual(r.positional, ["explain", "--foo", "option", "-x", "--bar=1", "-"]);
  });

  test("-- turns everything after it into positional text", () => {
    const r = parseFlags(["--write", "--", "--model", "x", "--"], spec);
    assert.deepEqual(r.flags, { write: true });
    assert.deepEqual(r.positional, ["--model", "x", "--"]);
  });

  test("missing value produces an error, not a crash", () => {
    const r = parseFlags(["--model"], spec);
    assert.deepEqual(r.errors, ["--model requires a value"]);
    assert.equal(r.flags.model, undefined);
    assert.deepEqual(parseFlags(["--scope"], spec).errors, ["--scope requires a value"]);
  });

  test("non-numeric number value is an error", () => {
    const r = parseFlags(["--max-turns", "lots"], spec);
    assert.equal(r.errors.length, 1);
    assert.match(r.errors[0], /expects a number/);
    assert.equal(parseFlags(["--max-turns=Infinity"], spec).errors.length, 1);
    assert.equal(parseFlags(["--max-turns", "-5"], spec).flags["max-turns"], -5);
  });

  test("short aliases", () => {
    const r = parseFlags(["-w", "-m", "qwen"], spec, { w: "write", m: "model" });
    assert.deepEqual(r.flags, { write: true, model: "qwen" });
  });

  test("empty number value is rejected", () => {
    assert.equal(parseFlags(["--max-turns="], spec).errors.length, 1);
    assert.equal(parseFlags(["--max-turns", " "], spec).errors.length, 1);
  });
});

describe("splitFlagsAndText", async () => {
  const { splitFlagsAndText } = await import("../../plugins/qwen/src/cli/args.mjs");
  const spec = { write: { type: "boolean" }, model: { type: "string" }, scope: { type: "list" } };
  test("leading flags are parsed, text is verbatim", () => {
    const r = splitFlagsAndText(`--write --model qwen4:35b-a3b --scope "src/**" it's "quoted"\n  line 2 $(x)`, spec);
    assert.deepEqual(r.flagTokens, ["--write", "--model", "qwen4:35b-a3b", "--scope", "src/**"]);
    assert.equal(r.text, `it's "quoted"\n  line 2 $(x)`);
    assert.deepEqual(r.ignored, []);
  });
  test("a flag mentioned in prose never grants anything", () => {
    const r = splitFlagsAndText("explain what --write does", spec);
    assert.deepEqual(r.flagTokens, []);
    assert.equal(r.text, "explain what --write does");
    assert.deepEqual(r.ignored, ["--write"]);
  });
  test("--flag=value and unknown leading flags", () => {
    assert.deepEqual(splitFlagsAndText("--model=a:b do it", spec), { flagTokens: ["--model=a:b"], text: "do it", ignored: [] });
    assert.deepEqual(splitFlagsAndText("--foo bar", spec), { flagTokens: [], text: "--foo bar", ignored: [] });
  });
});
