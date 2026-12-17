# 開發指南

開發前請先閱讀 `CLAUDE.md`（或 `AGENTS.md`）中的規範，特別是安全不變式。

## 1. 環境需求

- Node.js **>= 20.3**（無需 `npm install`：專案沒有 runtime dependencies）
- Claude Code CLI **>= 2.1.259**（整合測試與實際執行需要；目前驗證版本 2.1.347）
- git
- macOS 或 Linux（Linux 啟用 sandbox 需 `bubblewrap` 與 `socat`；Keychain 測試僅限 macOS）

## 2. Repository 結構

```text
qwen-plugin-cc/
  .claude-plugin/marketplace.json      marketplace（name: qwen-plugin-cc → plugin qwen, source ./plugins/qwen）
  plugins/qwen/                        ← 只有這個目錄會被安裝
    .claude-plugin/plugin.json
    skills/<command>/SKILL.md          /qwen:<command>
    skills/qwen-delegation/SKILL.md    內部 skill（user-invocable: false）
    agents/qwen-agent.md               subagent qwen:qwen-agent
    hooks/hooks.json                   PreToolUse edit guard、SessionEnd 清除網頁登入、載入 progress.mjs
    hooks/progress.mjs                 動態進度列（在 Claude Code 的 hook 環境執行，不能用 Node API）
    types/index.d.ts                   進度列的 session state 型別
    scripts/qwen-companion.mjs         唯一的指令進入點
    scripts/edit-guard-hook.mjs        hook 進入點
    src/
      cli/          參數切分、旗標解析、輸出呈現
      commands/     setup, doctor, config(models/model), tasks, jobs
      config/       schema、驗證、遷移
      credentials/  Keychain / secret-tool / env
      gateway/      Messages API 探測用戶端
      git/          安全 git 呼叫、快照、review context
      jobs/         launcher, worker, store, process
      permissions/  權限 profile + sandbox
      prompts/      委派 Prompt、系統防護、報告解析
      results/      結構化結果
      runtime/      provider 介面 + providers/claude-code, opencode
      security/     redact
      utils/        fs（私有目錄、原子寫入、鎖）、glob
      worktree/     worktree 生命週期
  tests/
    unit/           純函式測試（不需要 claude CLI）
    integration/    e2e：companion → worker → 真實 claude → mock gateway
    fixtures/mock-gateway.mjs
  docs/             ARCHITECTURE, SECURITY, CONFIGURATION, DEVELOPMENT, TROUBLESHOOTING
  PLAN.md  CLAUDE.md  AGENTS.md  README.md  CHANGELOG.md  qwen.md
```

## 3. 本機測試 Plugin

不經 marketplace，直接載入工作目錄中的 Plugin：

```bash
claude --plugin-dir ./plugins/qwen
```

然後在該 Session 中執行 `/qwen:setup https://your-gateway`、`/qwen:doctor` 等。修改 skills/agents/hooks 後使用 `/reload-plugins`。

也可以用本機 marketplace 的方式安裝（模擬真實安裝流程）：

```text
/plugin marketplace add /absolute/path/to/qwen-plugin-cc
/plugin install qwen@qwen-plugin-cc
/reload-plugins
```

直接呼叫 companion（不經 Claude Code）也可以：

```bash
export QWEN_PLUGIN_HOME="$(mktemp -d)"          # 不要碰觸自己的真實設定
node plugins/qwen/scripts/qwen-companion.mjs help
node plugins/qwen/scripts/qwen-companion.mjs config keys
echo '分析目前專案架構' | node plugins/qwen/scripts/qwen-companion.mjs task --args-stdin
```

## 4. 執行測試

```bash
npm test
```

- **單元測試**（`tests/unit/`）：參數解析、設定驗證、redact、glob、權限 profile、Runtime 呼叫參數組成、fs 工具等。不需要 `claude` CLI，也不連網。
- **整合測試**（`tests/integration/`）：以 `tests/fixtures/mock-gateway.mjs` 啟動本機 Mock Anthropic Gateway，經由 companion → detached worker → **真實 `claude` CLI** 執行完整流程。需要 PATH 上有 `claude`（>= 2.1.259）；找不到時整合測試會被略過（skip），而不是失敗。不使用真實模型，也不連網。
- 只跑單一類別：`node --test tests/unit/` 或 `node --test tests/integration/`。

### Mock Gateway

```bash
node tests/fixtures/mock-gateway.mjs <scenario.json> [port] [logFile]
# 印出 URL，例如 http://127.0.0.1:54321
```

- API Key 預設 `test-key`（環境變數 `MOCK_GATEWAY_KEY` 可覆寫）。
- scenario：`steps`（每一步為 `{ text }`、`{ tool, input }` 或 `{ tools: [...] }`，依請求中已有的 assistant 訊息數決定回應）、`mode`（`normal`、`sse-drop`、`slow`、`500`、`no-tools`）、`models`。
- Mock 只在本機產生回應，不會轉送任何請求。

對 Mock Gateway 手動操作時：

```bash
export QWEN_PLUGIN_HOME="$(mktemp -d)" QWEN_GATEWAY_API_KEY=test-key
node plugins/qwen/scripts/qwen-companion.mjs setup --allow-http-loopback --url http://127.0.0.1:54321 --model qwen4:35b-a3b
```

### 測試規則

- 每個測試使用獨立的 `QWEN_PLUGIN_HOME`（暫存目錄）與 `QWEN_PLUGIN_KEYCHAIN_SERVICE`，不得碰觸使用者真實設定或 Keychain 項目。
- 不得連線真實 Gateway 或 Anthropic。真實 Gateway 驗證只在使用者明確提供環境時手動執行（`/qwen:doctor`）。
- 測試用 Key 必須是假值。
- 文件中的狀態（實測 / Mock 測試 / 未驗證）要依據實際測試結果更新 `PLAN.md` 與 `README.md`。

## 5. 新增 Runtime provider

Runtime 透過 `src/runtime/index.mjs` 的註冊表解耦。新增 provider（例如完成 `opencode`）步驟：

1. 在 `plugins/qwen/src/runtime/providers/<name>.mjs` 匯出物件：

   ```js
   // @ts-check
   export const myProvider = {
     name: "my-runtime",
     /** @returns {{available:boolean, path?:string, version?:string, error?:string}} */
     detect(config) { /* 找到 binary、檢查最低版本；不可用時回傳 error */ },
     /** @returns {Promise<Outcome>} */
     async run(spec) { /* 見 docs/ARCHITECTURE.md §6 的 spec 與 Outcome 欄位 */ },
     /** @returns {string|null} 失敗原因；成功回傳 null */
     describeFailure(outcome) {},
   };
   ```

2. 在 `src/runtime/index.mjs` 的 `PROVIDERS` 註冊，並在 `src/config/config.mjs` 的 `PROVIDERS` enum 加入名稱。
3. 必須滿足的要求（與 `claude-code` provider 相同）：
   - 環境變數由 allow-list 建立；只提供 Gateway 憑證；不可能 fallback 到其他端點。
   - Prompt 不放在 argv；所有程序以參數陣列啟動，不使用 shell。
   - 唯讀模式必須由工具 / 權限 / 隔離機制**實際強制**；無法可靠強制時，`detect()` 或 `run()` 必須拒絕，而不是只靠 Prompt。
   - 支援 `spec.signal` 取消（終止整個子程序樹）、`timeoutMs`、`maxTurns`。
   - 透過 `onEvent` 回報 `tool_use` / `tool_result`，並填入 `toolCalls`、`testRuns`、`permissionDenials`，讓結果的事實來自實際工具事件。
   - 支援 session 延續（`sessionId` / `resumeSessionId`），或明確回報不支援。
   - 設定 `QWEN_PLUGIN_DEPTH=1` 防止遞迴。
4. 新增單元測試（呼叫參數組成）與整合測試（以 Mock Gateway）。
5. 更新 `docs/ARCHITECTURE.md`、`docs/SECURITY.md`、`docs/CONFIGURATION.md`、`PLAN.md`。

## 6. 新增指令

1. 在 `src/commands/` 實作，於 `scripts/qwen-companion.mjs` 的 `switch` 分派並更新 `HELP`。
2. 新增 `plugins/qwen/skills/<command>/SKILL.md`：以 quoted heredoc（`<<'QWEN_ARGS_${CLAUDE_SESSION_ID}'`）把 `$ARGUMENTS` 經 stdin 傳給 `qwen-companion.mjs <command> --args-stdin`；`allowed-tools: Bash(node:*)`。
3. 更新 `README.md` 指令表與 `CHANGELOG.md`。

## 7. 除錯

- `QWEN_DEBUG=1`：錯誤時輸出（經 redact 的）stack trace。
- Job 檔案：`$QWEN_PLUGIN_HOME/jobs/<job-id>/`（`events.jsonl`、`worker.log`、`result.json`、`prompt.md`、`diff.patch`）。
- Runtime 子程序的 session 紀錄位於 `$QWEN_PLUGIN_HOME/runtime/claude-config/`。
