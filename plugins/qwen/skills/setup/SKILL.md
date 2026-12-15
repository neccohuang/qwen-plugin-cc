---
name: setup
description: Configure the Qwen plugin — gateway URL, API key (entered in a private dialog, stored in Keychain), default model — and check the environment
argument-hint: '[<gateway-url>] [--model <id>] [--set-key] [--allow-http-loopback]'
disable-model-invocation: true
allowed-tools: Bash(node:*), AskUserQuestion
---

Set up the Qwen plugin. Setup needs exactly two things from the user: the **gateway URL** and the **API key (token)**. There is no login flow.

## Hard rule about the API key

Never ask the user to type or paste the API key / token into this conversation, and never put it on a command line. Anything in the conversation is sent to the main model provider. The companion collects the key itself in a private hidden-input dialog (macOS) or hidden terminal prompt and stores it in the OS credential store. If the user pastes a key into the chat anyway, do not use it: tell them it is now in the conversation history, that they should rotate it on the gateway, and continue with the dialog flow.

## Step 1 — run setup

Run (Bash, `timeout: 600000`; the raw arguments go on stdin exactly as given):

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/qwen-companion.mjs" setup --args-stdin <<'QWEN_ARGS_${CLAUDE_SESSION_ID}'
$ARGUMENTS
QWEN_ARGS_${CLAUDE_SESSION_ID}
```

Before running it, tell the user in one line: "A dialog will open to enter your gateway API key — it goes straight to your Keychain and is never shown to Claude." (Only if a key will be needed, i.e. this is a first setup or `--set-key` was passed.)

## Step 2 — handle `NEEDS:` in the output

The last line is either `✅ Setup complete…` or `NEEDS: <items>`.

- `gateway_url`: ask the user for their gateway base URL in a normal message (e.g. `https://gateway.example.com`; it must be https). Then rerun Step 1 with the URL as the argument (put it between the heredoc markers). A plain-http URL is only accepted for localhost/127.0.0.1 and only if the user explicitly asks for it (`--allow-http-loopback`).
- `api_key`: the dialog was cancelled or could not open. If it was cancelled, ask whether to try again (`--set-key`). If no dialog/terminal was available, tell the user to run this in their own terminal (not in Claude), then rerun `/qwen:setup`:
  `node "${CLAUDE_PLUGIN_ROOT}/scripts/qwen-companion.mjs" setup --set-key`
  (show the real expanded path). On Linux without libsecret they can instead export `QWEN_GATEWAY_API_KEY` before starting Claude Code.
- `valid_api_key`: the gateway rejected the key. Offer to re-enter it: rerun Step 1 with `--set-key`.
- `default_model`: several models were discovered. Use `AskUserQuestion` once to let the user pick one (list up to 4 discovered models as options; "Other" lets them type any model id, including ids with colons such as `qwen4:35b-a3b`). Then run:
  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/scripts/qwen-companion.mjs" model --args-stdin <<'QWEN_ARGS_${CLAUDE_SESSION_ID}'
  <chosen model id>
  QWEN_ARGS_${CLAUDE_SESSION_ID}
  ```
- `runtime`: the `claude` CLI is missing or too old for the isolated runtime; show the message.

## Step 3 — finish

Present the final setup output as-is. The user cannot see the Bash output (the terminal collapses it), so copy it into your reply. When setup is complete, suggest `/qwen:doctor` to verify SSE streaming, tool calling and the end-to-end agent run against the real gateway.
