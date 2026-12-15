#!/usr/bin/env node
// @ts-check
// Qwen plugin companion: the single entry point used by the plugin's slash
// commands, subagent and hooks.
//
//   node qwen-companion.mjs <command> [args...]
//   node qwen-companion.mjs <command> --args-stdin      (raw $ARGUMENTS on stdin;
//        split without a shell, so user text can never be executed)
//   node qwen-companion.mjs task --envelope-stdin       (JSON delegation envelope)
import fs from "node:fs";
import { splitArgs, splitFlagsAndText } from "../src/cli/args.mjs";
import { redact } from "../src/security/redact.mjs";
import { UserError } from "../src/jobs/launcher.mjs";

const HELP = `## Qwen plugin — commands

Setup & diagnostics
- /qwen:setup [<gateway-url>] [--model <id>] [--set-key]   configure gateway URL + API key (key entered in a hidden dialog, stored in Keychain)
- /qwen:doctor [--quick]                                   check config, credentials, runtime isolation, gateway (auth/SSE/tool calling/cancel/errors/context) and an end-to-end agent run
- /qwen:models                                             list models (auto-discovered via GET /v1/models when available)
- /qwen:model <id>                                         set the default Qwen model (your main Claude model is unchanged)
- /qwen:config [show|keys|get|set|reset|delete-key]        view / change settings

Delegate work (runs a separate agent on your gateway)
- /qwen:task <text>                 general task (read-only unless --write)
- /qwen:implement --write <text>    implement a feature
- /qwen:fix --write <text>          fix a bug
- /qwen:test [--write] <text>       write and/or run tests
- /qwen:rescue [--write] <text>     deep investigation of a hard problem
- /qwen:review [--base <ref>] [focus]          read-only review of uncommitted changes (or a branch)
- /qwen:adversarial-review [--base <ref>] [focus]  read-only adversarial code/architecture review

Jobs
- /qwen:status [job-id]   /qwen:result [job-id] [--full]   /qwen:cancel [job-id]
- /qwen:resume [--job-id <id>] <follow-up>   continue a previous job's agent session
- /qwen:jobs [--all] [--cleanup <job-id> [--delete-branch] [--discard-ignored]]

Flags for task commands (must come BEFORE the description)
  --write | --read-only        permission mode (default: read-only)
  --background | --wait        return immediately, or wait for the result (default: wait up to 9 min, then keep running in background)
  --worktree                   run in a new git worktree + branch (parallel-safe); with uncommitted changes add
                               --include-uncommitted or --exclude-uncommitted
  --worktree-path <path>       use an existing worktree of this repo
  --model <id>   --timeout <seconds>   --max-turns <n>   --effort auto|low|medium|high   --scope <glob> (repeatable)   --return-mode full|summary|local   --json
`;

const TEXT_COMMANDS = new Set(["task", "implement", "fix", "rescue", "test", "review", "adversarial-review", "resume"]);

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(argv) {
  let [command = "help", ...rest] = argv;
  let envelope;
  /** @type {string[]} */
  let ignoredFlags = [];
  if (rest.includes("--args-stdin")) {
    rest = rest.filter((a) => a !== "--args-stdin");
    const raw = (await readStdin()).trim();
    if (TEXT_COMMANDS.has(command)) {
      const { TASK_FLAGS } = await import("../src/commands/tasks.mjs");
      const s = splitFlagsAndText(raw, TASK_FLAGS);
      rest = [...rest, ...s.flagTokens, "--", s.text];
      ignoredFlags = s.ignored;
    } else rest = [...rest, ...splitArgs(raw)];
  } else if (rest.includes("--envelope-stdin")) {
    rest = rest.filter((a) => a !== "--envelope-stdin");
    const raw = await readStdin();
    try {
      envelope = JSON.parse(raw);
    } catch {
      throw new UserError("--envelope-stdin expects a JSON object on stdin");
    }
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) throw new UserError("--envelope-stdin expects a JSON object");
  }

  switch (command) {
    case "help":
    case "--help":
    case "-h":
      return HELP;
    case "setup":
      return (await import("../src/commands/setup.mjs")).setupCommand(rest);
    case "doctor":
      return (await import("../src/commands/doctor.mjs")).doctorCommand(rest);
    case "models":
      return (await import("../src/commands/config.mjs")).modelsCommand(rest);
    case "model":
      return (await import("../src/commands/config.mjs")).modelCommand(rest);
    case "config":
      return (await import("../src/commands/config.mjs")).configCommand(rest);
    case "task":
    case "implement":
    case "fix":
    case "rescue":
    case "test":
    case "review":
    case "adversarial-review":
    case "resume":
      return (await import("../src/commands/tasks.mjs")).taskCommand(envelope?.kind && command === "task" ? envelope.kind : command, rest, { stdinEnvelope: envelope, ignoredFlags });
    case "status":
      return (await import("../src/commands/jobs.mjs")).statusCommand(rest);
    case "result":
      return (await import("../src/commands/jobs.mjs")).resultCommand(rest);
    case "cancel":
      return (await import("../src/commands/jobs.mjs")).cancelCommand(rest);
    case "jobs":
      return (await import("../src/commands/jobs.mjs")).jobsCommand(rest);
    case "_worker": {
      const { runWorker } = await import("../src/jobs/worker.mjs");
      await runWorker(rest[0]);
      return null;
    }
    default:
      throw new UserError(`unknown command: ${command}\n\n${HELP}`);
  }
}

main(process.argv.slice(2)).then(
  (out) => {
    if (out) process.stdout.write(redact(String(out)) + "\n");
    // Detached workers may leave handles (timers) — exit explicitly.
    process.exit(0);
  },
  (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    process.stdout.write(redact(`Error: ${msg}`) + "\n");
    if (process.env.QWEN_DEBUG && err?.stack) fs.writeSync(2, redact(err.stack) + "\n");
    process.exit(1);
  }
);
