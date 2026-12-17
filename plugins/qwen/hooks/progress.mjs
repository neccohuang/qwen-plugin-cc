// @ts-check
// Shows running Qwen jobs, animated, in a row above the prompt. Runs inside
// Claude Code's own hook environment (no Node): scripts/progress.mjs reads the
// job files. Display only: it never changes or refuses a tool call.
import { atom, read, update } from "claude-code";

const MAX_ROWS = 3;
const IDLE_SECONDS = 15;

const jobs = atom(/** @type {const} */ ({ plugin: "qwen", key: "jobs" }), [], { shape: "jobs-1" });

let watching = false;
let again = false; // asked to watch while a watch was about to end
let calls = 0; // companion commands running now; one may wait for a dialog before its job exists

/** Follows the job files until no job is active. One at a time. */
async function watch($, idleSeconds) {
  if (watching) {
    again = true;
    return;
  }
  watching = true;
  let idle = idleSeconds;
  try {
    do {
      again = false;
      const child = $.process.spawn({
        argv: ["node", `${$.plugin.root}/scripts/progress.mjs`, String(idle)],
        env: await $.process.hookEnv(),
      });
      let rest = "";
      for await (const { stream, text } of child) {
        if (stream !== "stdout") continue;
        const lines = (rest + text).split("\n");
        rest = lines.pop() ?? "";
        const latest = lines.at(-1);
        if (latest) {
          const next = JSON.parse(latest);
          await update($, jobs, () => next);
        }
      }
      if ((await child.result).code !== 0) break;
      idle = IDLE_SECONDS;
    } while (again || calls > 0);
  } catch {
    // No progress row; the job itself is not affected.
  } finally {
    watching = false;
    await update($, jobs, () => []).catch(() => {});
  }
}

/** @type {import("claude-code").Register} */
export const register = (on) => {
  // Background jobs of a resumed session.
  on("session.start", async ($, e, next) => {
    const started = await next(e);
    void watch($, 0);
    return started;
  });

  on("tool.call", { tool: "Bash" }, async ($, e, next) => {
    if (!String(e.command).includes("qwen-companion.mjs")) return next(e);
    calls += 1;
    void watch($, IDLE_SECONDS);
    try {
      return await next(e);
    } finally {
      calls -= 1;
    }
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const list = await read($, jobs);
    if (!list.length || e.props.hasSurvey) return next(e);
    const { Box, Text, Progress } = $.ui.resolve(e);
    const more = list.length - MAX_ROWS;
    return h(
      Box,
      { flexDirection: "column" },
      ...list.slice(0, MAX_ROWS).map((job) => h(Progress, { label: job.label, valueText: job.elapsed })),
      more > 0 ? h(Text, { dimColor: true }, `+${more} more Qwen jobs`) : null,
    );
  });
};
