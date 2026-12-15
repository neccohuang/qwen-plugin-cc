import { test } from "node:test";
import assert from "node:assert/strict";
import { src } from "../helpers.mjs";

const { minimatch } = await src("utils/glob.mjs");

const cases = [
  ["src/a.js", "src/*.js", true],
  ["src/sub/a.js", "src/*.js", false],
  ["src/sub/a.js", "src/**", true],
  ["src/sub/deep/a.js", "src/**/*.js", true],
  ["src/a.js", "src/**/*.js", true],
  ["a.js", "**/*.js", true],
  ["x/y/a.js", "**/*.js", true],
  ["x/y/a.ts", "**/*.js", false],
  ["src", "src", true],
  ["src/x/y", "src", true],
  ["src/x/y", "src/", true],
  ["srcfoo/x", "src", false],
  ["./src/a.js", "src/*.js", true],
  ["src/a.js", "./src/*.js", true],
  ["a1.js", "a?.js", true],
  ["a12.js", "a?.js", false],
  ["a/.js", "a?.js", false],
  ["a+b.js", "a+b.js", true],
  ["aab.js", "a+b.js", false],
  ["file(1).js", "file(1).*", true],
  ["docs/a.md", "src/**", false],
  ["src.js", "src/**", false],
];

for (const [file, pattern, expected] of cases) {
  test(`minimatch(${JSON.stringify(file)}, ${JSON.stringify(pattern)}) === ${expected}`, () => {
    assert.equal(minimatch(file, pattern), expected);
  });
}
