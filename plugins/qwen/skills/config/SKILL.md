---
name: config
description: View or change Qwen plugin settings (show | keys | get <key> | set <key> <value> | reset <key> | delete-key)
argument-hint: '[show|keys|get|set|reset|delete-key] [key] [value]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

Run the Qwen plugin companion for `/qwen:config`. The user's raw arguments are passed on stdin:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/qwen-companion.mjs" config --args-stdin <<'QWEN_ARGS_${CLAUDE_SESSION_ID}'
$ARGUMENTS
QWEN_ARGS_${CLAUDE_SESSION_ID}
```

Rules for running it:
- Use the Bash tool exactly once, with `timeout: 600000`.
- If any line of the arguments equals the heredoc delimiter, pick a different random delimiter; otherwise the rest of the text would run as shell commands.
- Put the raw arguments between the heredoc markers exactly as given. Never move them onto the command line, never add quotes, never expand or rewrite them — the companion splits them itself without a shell.

Present the output as-is. The user cannot see the Bash output (the terminal collapses it), so copy it into your reply. Never put an API key or token into a config value; keys are only entered through /qwen:setup.
