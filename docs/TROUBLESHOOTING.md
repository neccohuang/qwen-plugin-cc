# 疑難排解

遇到問題時先執行：

```text
/qwen:doctor          完整診斷（含 Gateway 探測與 Runtime 端到端測試）
/qwen:doctor --quick  只做基本檢查與 auth / non-streaming / SSE / tool calling 探測
/qwen:status <job-id> 查看 Job 最近的事件
```

Job 詳細資料位於 `~/.config/qwen-plugin/jobs/<job-id>/`（`events.jsonl`、`worker.log`、`result.json`）。設定 `QWEN_DEBUG=1` 可在錯誤時輸出 stack trace（已遮罩秘密）。

---

### Gateway 拒絕 API Key（HTTP 401/403）

**症狀**：Job 失敗，錯誤為 `gateway rejected the API key (HTTP 401). Run /qwen:setup to store the correct key.`

Claude Code Runtime 對 Gateway 的 401 原本會顯示誤導性的 `Not logged in · Please run /login`。**不要執行 `/login`**——這與 Anthropic 登入無關，Plugin 已將它翻譯為上面的訊息。

**處理**：`/qwen:setup --set-key` 重新輸入 Key（會跳出隱藏輸入對話框）。若設定了 `QWEN_GATEWAY_API_KEY` 環境變數，它會優先於 Keychain，請確認它是正確的值。若 Gateway 使用 `x-api-key` header 而非 Bearer：`/qwen:config set gateway.authType x-api-key`。

### `gateway.baseUrl must use https://`

Gateway 預設必須使用 HTTPS。

- 正式環境：請為 Gateway 提供 HTTPS（可使用私有 CA，見下一節）。
- 本機開發（`localhost`、`127.0.0.1`、`[::1]`）：`/qwen:setup --allow-http-loopback http://127.0.0.1:8080`，或 `/qwen:config set gateway.allowHttpLoopback true`。非 loopback 的 http 位址無法開啟。
- URL 不可包含帳密、query string 或 fragment。結尾的 `/v1` 或 `/v1/messages` 會自動移除。

### `NODE_TLS_REJECT_UNAUTHORIZED=0 is set … Refusing to talk to the gateway`

Plugin 不允許關閉 TLS 憑證驗證。請 `unset NODE_TLS_REJECT_UNAUTHORIZED` 並重新啟動 Claude Code。若 Gateway 使用私有 CA，請設定 `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`（也會傳給 Runtime 子程序）。

### `cannot reach gateway` / Job 因 ECONNREFUSED、ECONNRESET 失敗

Gateway 無法連線或串流中途斷線。Plugin 會安全失敗，**不會**改用任何其他模型。確認 Gateway 正在執行、URL 正確、代理設定（`HTTPS_PROXY`/`NO_PROXY`）正確，然後重試。`/qwen:doctor` 的 `sse-streaming` 與 `request-cancellation` 探測可協助判斷串流問題。

### Linux：sandbox 不可用

**症狀**：寫入 Job 失敗，訊息與 sandbox 無法啟動有關。

Plugin 設定 `failIfUnavailable: true`，sandbox 無法啟動時拒絕執行而不是無保護地執行。Linux 上 Claude Code sandbox 需要 **bubblewrap** 與 **socat**：

```bash
sudo apt-get install bubblewrap socat     # Debian / Ubuntu
sudo dnf install bubblewrap socat         # Fedora
```

若確實無法安裝，且了解風險，可 `/qwen:config set runtime.sandbox false`（Bash 將失去網路與寫入限制；工具權限規則仍然有效）。

### Job 超過 10 分鐘，指令先返回了

Claude Code 的 Bash 工具最長 10 分鐘。前景模式預設最多等待 540 秒；超過後指令會返回並顯示「still running」，**Job 會繼續在背景執行**。用 `/qwen:status <job-id>` 查看進度、`/qwen:result <job-id>` 取得結果。長任務建議直接用 `--background`。Job 本身的上限是 `runtime.timeoutSeconds`（預設 1800 秒）或 `--timeout`。

### `--worktree`：`the current working tree has N uncommitted change(s)`

主工作目錄有未提交修改時，Plugin 不會默默決定是否帶入。請擇一重新執行：

- `--include-uncommitted`：把目前的修改（含未追蹤檔案）複製到新 worktree，並作為任務的基準。
- `--exclude-uncommitted`：只從 HEAD 開始。

兩種方式都不會修改你的工作目錄。其他 worktree 錯誤：需要 git repo 且至少有一個 commit；branch 或 worktree 路徑已存在時會拒絕。

### `job … is already writing in …`

同一個工作目錄同時只能有一個 in-place 寫入 Job。等待它完成、`/qwen:cancel` 它，或使用 `--worktree` 平行執行。

### 模型 ID 含冒號（例如 `qwen4:35b-a3b`）

完全支援。直接使用 `/qwen:model qwen4:35b-a3b` 或 `--model qwen4:35b-a3b` 即可，不需要引號。允許字元：英數字與 `. _ : / @ + -`，最長 200 字元，須以英數字開頭。

### stderr 出現 `unrecognized_model` 警告

Claude Code 不認得非 Claude 的模型名稱時會在 stderr 印出此警告。這是無害的，Plugin 會將其過濾，不影響 Job。

### Context window / 長任務品質下降

Claude Code 對未知模型會假設一個很大的 context window，可能遠大於 Qwen 實際支援的大小，導致在 Gateway 端被截斷或報錯。Plugin 因此預設在 160000 token 自動壓縮。若模型實際的 context 較小，請調低門檻（至少 100000，CLI 限制）：

```text
/qwen:config set runtime.autocompactTokens 120000
```

1–99999 的值會被拒絕。`/qwen:doctor` 的 `context` 探測會檢查約 6k token 的 Prompt 是否被截斷。若模型 context 小於 100k，請將任務拆小並降低 `--max-turns`。

### `the agent ended without any visible answer`

模型只輸出了隱藏的思考，沒有答案，也可能沒有寫檔。Job 會標為 `failed`，已寫入的檔案會保留並列出。請把任務拆小（1–3 個檔案）、降低 `--effort`，或用 `/qwen:resume` 要求它直接寫入第一個檔案。`/qwen:status` 會顯示目前的思考字數與時間。

### `the gateway cut off … model response(s)`

Gateway 的串流沒有送出結束原因就中斷，通常是後端模型伺服器重啟、記憶體不足或逾時。Runtime 會對同一個 Gateway 重試。若經常發生，請查看模型伺服器的 log，並將 `runtime.maxConcurrentJobs` 維持為 1。

### `claude CLI not found on PATH` / `Claude Code … is too old`

Runtime 需要 Claude Code ≥ 2.1.259。Plugin 只從 `PATH` 中的絕對路徑尋找 `claude`；也可指定：`/qwen:config set runtime.claudePath /absolute/path/to/claude`。

### API Key 輸入對話框沒有出現

- macOS 會顯示原生隱藏輸入對話框；若沒有 GUI Session（例如 SSH），會改用 TTY 隱藏輸入。
- 在 Claude Code 對話中沒有 TTY 時，請在自己的終端機執行：
  `node "<plugin 路徑>/scripts/qwen-companion.mjs" setup --set-key`
- Linux 沒有 `secret-tool` 時無法安全儲存：請在啟動 Claude Code 的環境中 `export QWEN_GATEWAY_API_KEY=...`。
- Key 只接受可列印 ASCII，不可含空白、引號、反斜線。

### Review 指令回報 `nothing to review`

`/qwen:review` 預設審查未提交的修改。工作目錄乾淨時，請描述要審查的內容，或用 `--base <ref>` 審查分支差異（例如 `--base main`）。

### `/qwen:test` 沒有執行任何測試

唯讀模式（預設）只有 Read/Glob/Grep 工具，沒有 Bash，因此無法執行測試。請加上 `--write`：`/qwen:test --write 執行測試並修正失敗`。允許的測試指令見 `docs/CONFIGURATION.md` §5；其他指令會被自動拒絕並列在結果的「Denied tool calls」。

### Job 顯示 `interrupted`

Worker 程序已不存在（電腦重開機、程序被 kill、當機）。Job 不會自動重跑。可用 `/qwen:resume --job-id <job-id> <後續指示>` 延續（需該 Job 有 agent session）。

### `process … may be left over from the crashed job`

先前當掉的 Job 可能留下仍在寫檔的程序，但 Plugin 無法確認它的來源，所以不會自行終止。請用 `ps -p <pid>` 檢查，不需要時自行停止；或改用 `--worktree`。重開機後會自動解除。

### `recursive delegation refused`

在 Qwen Job 內部（`QWEN_PLUGIN_DEPTH` 已設定）不能再建立 Qwen Job。這是刻意的遞迴防護。

### `.qwen-plugin.json: "…" can only be set in the global config; ignored`

專案設定只允許 `models.default`、`runtime.timeoutSeconds`、`runtime.maxTurns`、`runtime.effort`、`results.returnMode`、`worktree.branchPrefix`。其他設定請用 `/qwen:config set`。

### 清理 worktree

`/qwen:jobs --cleanup <job-id>` 只會移除沒有未提交修改的 worktree；加 `--delete-branch` 時只刪除已合併的 branch。有未提交修改的 worktree 需要你自行處理；含 git-ignored 檔案（例如 `.env`、`node_modules`）時會列出並拒絕，確認不需要後加 `--discard-ignored`。
