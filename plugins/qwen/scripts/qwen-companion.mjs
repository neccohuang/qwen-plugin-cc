#!/usr/bin/env node
// @ts-check
// Qwen plugin companion: the single entry point used by the plugin's slash
// commands, subagent and hooks.
//
//   node qwen-companion.mjs <command> [args...]
//   node qwen-companion.mjs <command> --args-stdin      (raw $ARGUMENTS on stdin;
//        split without a shell, so user text can never be executed)
//   node qwen-companion.mjs task --envelope-stdin       (delegation envelope, see src/cli/envelope.mjs)
import fs from "node:fs";
import { splitArgs, splitFlagsAndText } from "../src/cli/args.mjs";
import { parseEnvelope } from "../src/cli/envelope.mjs";
import { redact } from "../src/security/redact.mjs";
import { UserError } from "../src/jobs/launcher.mjs";

const HELP = `## Qwen plugin — commands

- /qwen <anything>   say what you want in plain words; Claude picks the right command below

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
- /qwen:research [--login <url>] <text with URLs>     read web pages and summarise them (no access to your project)
- /qwen:download [--out <folder>] [--login <url>] <text with URLs>   download the images, backgrounds or files you describe
- /qwen:review [--base <ref>] [focus]          read-only review of uncommitted changes (or a branch)
- /qwen:adversarial-review [--base <ref>] [focus]  read-only adversarial code/architecture review

Jobs
- /qwen logout               close login windows and delete their logins now
- /qwen:status [job-id]   /qwen:result [job-id] [--full]   /qwen:cancel [job-id]
- /qwen:resume [--job-id <id>] <follow-up>   continue a previous job's agent session
- /qwen:jobs [--all] [--cleanup <job-id> [--delete-branch] [--discard-ignored]]

Flags for task commands (must come BEFORE the description)
  --write | --read-only        permission mode (default: read-only)
  --background | --wait        return immediately, or wait for the result (default: wait up to 9 min, then keep running in background)
  --worktree                   run in a new git worktree + branch (parallel-safe); with uncommitted changes add
                               --include-uncommitted or --exclude-uncommitted
  --worktree-path <path>       use an existing worktree of this repo
  --allow-domain <host>        let this one write job reach a site (repeatable); a dialog asks the user first
  --login <url>                research/download: log in to this site yourself in a separate Chrome window first; kept until the session ends
  --model <id>   --timeout <seconds>   --max-turns <n>   --effort auto|low|medium|high|xhigh|max   --scope <glob> (repeatable)   --return-mode full|summary|local   --json
`;

const TEXT_COMMANDS = new Set(["task", "implement", "fix", "rescue", "test", "review", "adversarial-review", "research", "download", "resume"]);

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
    if (command === "answer") rest = [...rest, "--", raw]; // all text, no flags
    else if (TEXT_COMMANDS.has(command)) {
      const { TASK_FLAGS } = await import("../src/commands/tasks.mjs");
      const s = splitFlagsAndText(raw, TASK_FLAGS);
      rest = [...rest, ...s.flagTokens, "--", s.text];
      ignoredFlags = s.ignored;
    } else rest = [...rest, ...splitArgs(raw)];
  } else if (rest.includes("--envelope-stdin")) {
    rest = rest.filter((a) => a !== "--envelope-stdin");
    const raw = await readStdin();
    try {
      envelope = parseEnvelope(raw);
    } catch (err) {
      throw new UserError(/** @type {Error} */ (err).message);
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
    case "research":
    case "download":
    case "resume":
      return (await import("../src/commands/tasks.mjs")).taskCommand(envelope?.kind && command === "task" ? envelope.kind : command, rest, { stdinEnvelope: envelope, ignoredFlags });
    case "answer":
      return (await import("../src/commands/tasks.mjs")).answerCommand(rest);
    case "status":
      return (await import("../src/commands/jobs.mjs")).statusCommand(rest);
    case "result":
      return (await import("../src/commands/jobs.mjs")).resultCommand(rest);
    case "cancel":
      return (await import("../src/commands/jobs.mjs")).cancelCommand(rest);
    case "jobs":
      return (await import("../src/commands/jobs.mjs")).jobsCommand(rest);
    case "logout": {
      const { closeLogins } = await import("../src/web/login-browser.mjs");
      const sites = await closeLogins();
      return sites.length ? `Closed the login window and deleted the login for: ${sites.join(", ")}` : "No web logins are stored.";
    }
    case "_worker": {
      const { runWorker } = await import("../src/jobs/worker.mjs");
      await runWorker(rest[0]);
      return null;
    }
    default:
      throw new UserError(`unknown command: ${command}\n\n${HELP}`);
  }
}

/** Exit only after the text has left the process: pipes hold 64 KB and drop the rest. */
function printAndExit(/** @type {string} */ text, /** @type {number} */ code) {
  if (!text) process.exit(code);
  process.stdout.on("error", () => process.exit(code)); // reader went away
  process.stdout.write(redact(text) + "\n", () => process.exit(code));
}

main(process.argv.slice(2)).then(
  // Detached workers may leave handles (timers) — exit explicitly.
  (out) => printAndExit(out ? String(out) : "", 0),
  (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    if (process.env.QWEN_DEBUG && err?.stack) fs.writeSync(2, redact(err.stack) + "\n");
    printAndExit(`Error: ${msg}`, 1);
  }
);
