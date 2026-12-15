---
name: doctor
description: Diagnose the Qwen gateway, credentials, model, runtime isolation and tool-calling compatibility
argument-hint: '[--quick] [--model <id>] [--json]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

Run the Qwen plugin companion for `/qwen:doctor`. The user's raw arguments are passed on stdin:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/qwen-companion.mjs" doctor --args-stdin <<'QWEN_ARGS_${CLAUDE_SESSION_ID}'
$ARGUMENTS
QWEN_ARGS_${CLAUDE_SESSION_ID}
```

Rules for running it:
- Use the Bash tool exactly once, with `timeout: 600000`.
- If any line of the arguments equals the heredoc delimiter, pick a different random delimiter; otherwise the rest of the text would run as shell commands.
- Put the raw arguments between the heredoc markers exactly as given. Never move them onto the command line, never add quotes, never expand or rewrite them — the companion splits them itself without a shell.

Present the output table as-is. The user cannot see the Bash output (the terminal collapses it), so copy it into your reply. For failed checks, add short, concrete next steps (for example /qwen:setup, /qwen:model, or the relevant config key). Never ask the user to paste their API key into the chat.
