// @ts-check
// Collect the git material a read-only review job needs (the agent itself has
// no Bash in read-only mode, so we gather it here with fixed argv).
import { git, statusEntries, headOrEmptyTree, repoRoot } from "./git.mjs";

const MAX_CHARS = 150000;

export function collectReviewContext(cwd, { base } = {}) {
  if (git(cwd, ["rev-parse", "--is-inside-work-tree"]).status !== 0) {
    return { empty: true, text: "", description: "not a git repository" };
  }
  cwd = repoRoot(cwd) ?? cwd; // git reports paths relative to the repository root
  let text = "";
  let description;
  if (base) {
    if (git(cwd, ["rev-parse", "--verify", "-q", `${base}^{commit}`]).status !== 0) throw new Error(`unknown base ref: ${base}`);
    description = `branch diff ${base}...HEAD`;
    text += git(cwd, ["log", "--oneline", "--no-decorate", "-n", "50", `${base}..HEAD`]).stdout;
    text += "\n" + git(cwd, ["diff", "--stat", `${base}...HEAD`]).stdout;
    text += "\n" + git(cwd, ["diff", "--no-color", "--no-ext-diff", `${base}...HEAD`]).stdout;
  } else {
    description = "uncommitted working-tree changes (staged, unstaged and untracked)";
    const entries = statusEntries(cwd);
    if (!entries.length) return { empty: true, text: "", description };
    text += "git status:\n" + entries.map((e) => `${e.code} ${e.path}`).join("\n") + "\n\n";
    text += git(cwd, ["diff", "--no-color", headOrEmptyTree(cwd)]).stdout;
    const untracked = entries.filter((e) => e.code === "??").map((e) => e.path);
    for (const f of untracked.slice(0, 100)) {
      text += git(cwd, ["diff", "--no-color", "--no-index", "--", "/dev/null", f]).stdout;
      if (text.length > MAX_CHARS) break;
    }
  }
  const truncated = text.length > MAX_CHARS;
  if (truncated) text = text.slice(0, MAX_CHARS) + `\n[... diff truncated at ${MAX_CHARS} characters; use Read to inspect remaining files ...]`;
  return { empty: !text.trim(), text, description, truncated };
}
