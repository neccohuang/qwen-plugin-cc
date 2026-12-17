# 架構

本文件描述 `qwen-plugin-cc` 的實際架構（以 `plugins/qwen/` 內的程式碼為準）。架構變動時必須同步更新本文件。

## 1. 總覽

```text
User
  │
Claude Code 主 Session（Opus / Sonnet，使用者原本的登入與設定，不受影響）
  │
  ├── /qwen:<command>  (skills/<command>/SKILL.md)
  │        │  $ARGUMENTS 以 quoted heredoc 經 stdin 傳入（--args-stdin）
  │        ▼
  ├── subagent qwen:qwen-agent (agents/qwen-agent.md, 只有 Bash 工具)
  │        │  envelope 經 stdin 傳入（task --envelope-stdin）
  │        ▼
  │   node scripts/qwen-companion.mjs <command>         ← 唯一進入點
  │        │
  │        ├─ setup / doctor / models / model / config  → src/commands/*
  │        └─ task / implement / fix / test / rescue /
  │           review / adversarial-review / resume       → src/commands/tasks.mjs
  │                 │ prepareJob()  (src/jobs/launcher.mjs)
  │                 │   驗證、建立 worktree、建立 job record、寫入 prompt.md
  │                 │ spawnWorker() → detached 程序（獨立 process group）
  │                 ▼
  │           qwen-companion.mjs _worker <job-id>        (src/jobs/worker.mjs)
  │                 │ 排隊 → 取得併發 slot → 建立權限 profile
  │                 ▼
  │           Runtime provider（src/runtime/index.mjs → providers/claude-code.mjs）
  │                 │ spawn(argv 陣列, allow-list env)
  │                 ▼
  │           claude -p --output-format stream-json --verbose --restricted ...
  │                 │ (隔離的 CLAUDE_CONFIG_DIR，只有 Gateway 認證)
  │                 ▼
  │           使用者自有 AI Gateway  POST /v1/messages (Bearer)
  │                 ▼
  │           Ollama / oMLX → Qwen 模型
  │
  └── PreToolUse hook (hooks/hooks.json → scripts/edit-guard-hook.mjs)
         主 Agent 編輯檔案時，若該目錄有進行中的 in-place Qwen 寫入 Job → 詢問使用者（fail-open）
```

## 2. 元件

| 元件 | 路徑 | 職責 |
|---|---|---|
| Marketplace | `.claude-plugin/marketplace.json` | name `qwen-plugin-cc`；plugin `qwen`，source `./plugins/qwen` |
| Plugin manifest | `plugins/qwen/.claude-plugin/plugin.json` | name `qwen`，版本、授權 |
| Slash commands | `plugins/qwen/skills/<command>/SKILL.md` | 每個 skill 對應 `/qwen:<command>`；以 quoted heredoc 把 `$ARGUMENTS` 經 stdin 交給 companion，使用者文字永不經 shell 評估 |
| 內部 skill | `plugins/qwen/skills/qwen-delegation/SKILL.md` | `user-invocable: false`；指導主 Agent 何時、如何委派給 Qwen |
| Subagent | `plugins/qwen/agents/qwen-agent.md` | `qwen:qwen-agent`；工具只有 Bash；把委派 envelope（`key: value` 欄位、空行、任務內容；也接受 JSON）轉交 `qwen-companion.mjs task --envelope-stdin` |
| Hook | `plugins/qwen/hooks/hooks.json`、`scripts/edit-guard-hook.mjs` | PreToolUse（`Edit\|Write\|MultiEdit\|NotebookEdit`）衝突提示 |
| Hook | `plugins/qwen/hooks/hooks.json`、`scripts/session-end-hook.mjs` | SessionEnd：關閉登入視窗並刪除該 session 的網頁登入 |
| 動態進度列 | `plugins/qwen/hooks/progress.mjs`（`hooks.json` 的 `modules`）、`scripts/progress.mjs`、`src/jobs/progress.mjs`、`types/index.d.ts` | 在 `AbovePrompt` 顯示本 session 執行中的 Job。Session 開始時檢查一次，之後只在 Bash 執行 `qwen-companion.mjs` 時啟動讀取程序；沒有執行中的 Job 滿 15 秒即結束。只讀 Job 檔案、不連網、不改變工具呼叫；失敗時只是不顯示 |
| 網頁工具 | `scripts/web-tools-server.mjs`、`src/web/{tools,fetch,net-guard,html,download,deliver}.mjs` | `research`、`download` 專用的私有 MCP server：`fetch_page`、`download`、`process_file` |
| Chrome | `src/web/chrome.mjs` | 以 `--remote-debugging-pipe` 控制的拋棄式 Chrome：讀取 JavaScript 頁面、離線執行 `process_file` |
| 對外連線 | `src/web/egress-proxy.mjs` | Chrome 唯一的對外通道，只連到檢查過的公開位址；離線模式拒絕所有連線 |
| 登入視窗 | `scripts/login-browser.mjs`、`src/web/login-consent.mjs`、`src/web/login-browser.mjs` | 每個 session、每個網站一個看管程序與獨立 profile；規則見 SECURITY 3.1.1 |
| Companion | `plugins/qwen/scripts/qwen-companion.mjs` | 指令分派、輸出 `redact()`、錯誤處理 |
| `src/cli` | `args.mjs`、`render.mjs` | 無 shell 的參數切分與旗標解析；結果 / Job 呈現 |
| `src/commands` | `setup`、`doctor`、`config`（含 models/model）、`tasks`、`jobs` | 各指令實作 |
| `src/config` | `config.mjs` | schema、預設值、驗證、遷移、全域 + 專案合併 |
| `src/credentials` | `credentials.mjs` | Keychain / secret-tool / env；隱藏輸入 |
| `src/gateway` | `client.mjs` | Messages API 用戶端（只用於 setup/doctor 探測與模型探索） |
| `src/git` | `git.mjs`、`review-context.mjs` | 安全的 git 呼叫、快照、diff、衝突分析、review 內容收集 |
| `src/jobs` | `launcher.mjs`、`worker.mjs`、`store.mjs`、`process.mjs` | Job 建立、背景 worker、持久化、PID 驗證與終止 |
| `src/permissions` | `profiles.mjs` | read-only / write 權限 profile 與 sandbox 設定 |
| `src/prompts` | `builder.mjs` | 委派 Prompt、系統防護文字、最終報告解析 |
| `src/results` | `result.mjs` | 結構化結果（事實與模型自述分離） |
| `src/runtime` | `index.mjs`、`providers/claude-code.mjs`、`providers/opencode.mjs` | 可替換的 Runtime 介面 |
| `src/security` | `redact.mjs` | 秘密遮罩 |
| `src/utils` | `fs.mjs`、`glob.mjs` | 私有目錄、原子寫入、跨程序鎖、路徑檢查、glob |
| `src/worktree` | `worktree.mjs` | Worktree 建立、commit、合併建議、清理 |

## 3. Job 資料流

1. **進入**：使用者輸入 `/qwen:implement --write --worktree 新增會員 API`，skill 以 `node "${CLAUDE_PLUGIN_ROOT}/scripts/qwen-companion.mjs" implement --args-stdin` 搭配 quoted heredoc 執行；或主 Agent 透過 subagent `qwen:qwen-agent` 送出 JSON envelope。
2. **解析**：`splitArgs` 以 POSIX 規則切字但不做任何展開；`parseFlags` 解析旗標，未知的 `--xxx` 保留為任務文字。
3. **準備**（`prepareJob`）：
   - 遞迴檢查（`QWEN_PLUGIN_DEPTH`）→ `reconcile()` 修正失聯 Job → 載入有效設定。
   - 決定權限模式：`--write` / `--read-only` / 設定預設；`review`、`adversarial-review` 強制唯讀且拒絕 `--write`。
   - 前置檢查：Gateway URL、Runtime 版本（≥ 2.1.259）、API Key、模型 ID 格式、scope 格式。
   - 決定工作目錄：resume 沿用前一個 Job；`--worktree-path` 使用現有 worktree；`--worktree` 建立新 worktree。
   - 寫入衝突：同一 `working_directory` 已有進行中的寫入 Job 時拒絕。
   - Review 類：以固定 argv 的 git 指令收集 diff（唯讀 Agent 沒有 Bash），以 `<<<QWEN_DATA_BEGIN … QWEN_DATA_END>>>` 標示為不可信資料。
   - 建立 `job.json`、`prompt.md`。
4. **啟動**：`spawnWorker` 以 `detached: true` 啟動 `qwen-companion.mjs _worker <id>`（cwd `/`，輸出到 `worker.log`），並 `unref()`。
5. **等待或返回**：`--background` 立即回傳 Job ID；否則前景輪詢最多 `--wait-seconds`（預設 540 秒，低於 Claude Code Bash 工具 10 分鐘上限），逾時則回報「仍在背景執行」。
6. **Worker**：記錄自身身分（PID、啟動時間、命令標記）→ FIFO 排隊取得併發 slot → 檢查 TLS、Key、Runtime → 建立權限 profile → 執行 Runtime → 從 git 收集事實 → 必要時於 job branch 自動 commit 並產生合併建議 → 寫入 `result.json`、更新 `job.json`。
7. **Runtime**：`claude -p` 讀取 stdin 上的 Prompt，以 stream-json 輸出事件；Plugin 逐行解析 `system/init`、`assistant`（tool_use）、`user`（tool_result）、`result` 事件，寫入 `events.jsonl`。

## 4. Job 生命週期與狀態

```text
           prepareJob                tryAcquireSlot
 (none) ──────────────► queued ─────────────────────► running
                          │                              │
                          │ cancel                       ├─► completed   （無錯誤）
                          ▼                              ├─► failed      （runtime / gateway / isolation 錯誤）
                       cancelled ◄───────── cancel ──────┤
                                                         ├─► timed_out   （超過 timeout_seconds）
                                                         ├─► needs_help  （Qwen 提問；answer / resume 以新 Job 延續）
                                                         └─► cancelled
   queued / running 且 worker 程序已不存在（crash、重開機、kill -9）──reconcile()──► interrupted
```

- `TERMINAL = completed | failed | cancelled | timed_out | interrupted | needs_help`；`ACTIVE = queued | running`。
- `reconcile()` 在幾乎每個指令執行前呼叫。新建立但 worker 尚未登記的 Job 有 15 秒寬限期。
- 串流：`createResponseTracker` 讀取逐字串流，每 10 秒寫入一筆 `progress`，每次回應結束寫入一筆 `model_response`（字數、token、`stop_reason`、秒數）。**思考內容與未完成的工具參數不會寫入**。沒有 `stop_reason` 的回應視為被 Gateway 中斷並產生警告。
- 最終訊息為空白時 Job 為 `failed`。自行終止的 Job 沒有 `result` 事件，改用串流期間累計的回合數、權限拒絕與最後一段可見文字；被中斷的測試標為 `interrupted`。
- Claude Code 回答後會等待背景指令。只剩伺服器指令時 1 秒後收尾；有其他背景指令時最多再等 120 秒。
- 任務正常結束時，會停止 Agent 留下的背景程序（在 Runtime 仍存活時記錄其子孫程序，結束後驗證身分再終止）。
- Worker 已死但其 process group 仍有程序時，`reconcile()` 先終止其中**能證明屬於該 Job** 的程序（命令列含 job / session ID，或環境有 `QWEN_PLUGIN_JOB_ID`），才釋放併發名額。同群組中無法辨識的程序不會被終止，但會記錄在 `unattributed_processes`；它仍存活時，拒絕在同一 checkout 開始新的寫入 Job。早於上次開機的 Job 直接視為已結束。
- 程序身分驗證：`ps -o lstart= -o command=` 比對啟動時間與包含 job ID 的命令列；PID 被回收時不會誤判、不會誤殺。
- 取消：`terminateVerified` 先擷取所有子孫程序，再對 worker 的 process group 與每個子孫送 SIGTERM，8 秒後對仍存活的程序送 SIGKILL；每次送訊號前都重新驗證身分。Worker 收到 SIGTERM 時中止 Runtime（SIGTERM → 5 秒後 SIGKILL）。
- Max turns：`--max-turns` 傳給 CLI，另外 Plugin 以不重複的 `message.id` 計算主 Agent 的回合數（一次回應會拆成多則 `assistant` 訊息），超過 `maxTurns + 2` 時強制終止。

Job record（`job.json`）欄位：`job_id`、`kind`、`project_id`、`project_root`、`parent_session_id`、`agent_session_id`、`resume_of`、`resume_session`、`help_round`、`model`、`task`（截斷至 4000 字元）、`working_directory`、`checkout_root`、`worktree`、`worktree_owned`、`branch`、`base_commit`、`included_uncommitted`、`permission_mode`、`scope`、`runtime`、`timeout_seconds`、`max_turns`、`effort`（實際使用）、`effort_requested`（使用者指定，供 resume 沿用；未指定為 `null`）、`return_mode`、`warnings`、`status`、`created_at`、`started_at`、`finished_at`、`updated_at`、`exit_code`、`error`、`worker`、`result`（摘要）。

## 5. 儲存配置

根目錄 `qwenHome()`：`$QWEN_PLUGIN_HOME`，否則 `$XDG_CONFIG_HOME/qwen-plugin`，否則 `~/.config/qwen-plugin`。目錄 `0700`、檔案 `0600`。

```text
~/.config/qwen-plugin/
  config.json                    全域設定（不含 API Key）
  jobs/<job-id>/
    job.json                     Job record（經 redact）
    prompt.md                    送給 Agent 的 Prompt
    events.jsonl                 即時事件（init、tool_use、tool_result、text、stderr、result、finished…）
    worker.log                   worker 程序 stdout/stderr
    result.json                  結構化結果
    diff.patch                   Job 產生的 git diff（有變更時）
  locks/jobs/                    跨程序鎖（mkdir 互斥）
  runtime/claude-config/         Runtime 子程序專屬的 CLAUDE_CONFIG_DIR（session 紀錄也在此）
```

- Job ID 格式：`job-<base36 時間>-<4 hex>`（`JOB_ID_RE`），所有路徑組合前都先驗證。
- 已結束的 Job 超過 200 筆時刪除最舊的 Job 目錄（不會刪除 worktree）。
- Worktree 預設位於 repo 旁：`<repo>-worktrees/<job-id>`，branch `qwen/<job-id>`。

## 6. Runtime provider 介面

`src/runtime/index.mjs` 定義的介面（其餘程式碼不直接依賴特定 CLI）：

```js
{
  name: string,
  detect(config) -> { available: boolean, path?: string, version?: string, error?: string },
  run(spec) -> Promise<Outcome>,
  describeFailure(outcome) -> string | null,
}
```

`run(spec)` 的輸入：`binary`、`config`、`jobId`、`model`、`baseUrl`、`apiKey`、`configDir`、`workDir`、`profile`、`prompt`、`appendSystemPrompt`、`maxTurns`、`timeoutMs`、`sessionId`、`resumeSessionId`、`signal`、`onEvent`、`onStderr`。

`Outcome` 主要欄位：`sessionId`、`initModel`、`initTools`、`finalText`、`isError`、`subtype`、`apiErrorStatus`、`numTurns`、`permissionDenials`、`toolCalls`、`testRuns`、`exitCode`、`signal`、`terminated`（`timeout | cancelled | max_turns | isolation`）、`stderrTail`、`durationMs`、`resultSeen`、`spawnError`、`isolationError`。

已註冊的 provider：

| provider | 狀態 |
|---|---|
| `claude-code` | 已實作。需要 Claude Code ≥ 2.1.259 |
| `opencode` | **尚未實作**；`detect()` 回報不可用，`run()` 丟出錯誤（fail closed） |

### claude-code provider 的呼叫方式

```text
claude -p --output-format stream-json --verbose --include-partial-messages --model <model>
  --restricted --setting-sources "" --strict-mcp-config --disable-slash-commands
  --permission-prompts none
  --tools <profile.tools> --allowedTools <...> --disallowedTools <...>
  --max-turns <n> --effort <level> [--settings <sandbox JSON>] [--append-system-prompt <guard>]
  --autocompact <tokens，預設 160000>  [--session-id <uuid> | --resume <uuid>]
```

- Prompt 經 stdin 傳入，不放在 argv。
- 環境變數只從 allow-list 複製：`HOME USER LOGNAME SHELL PATH TMPDIR LANG LC_ALL LC_CTYPE TZ TERM`、代理設定（`HTTPS_PROXY` 等）與 CA 設定（`NODE_EXTRA_CA_CERTS`、`SSL_CERT_FILE`、`SSL_CERT_DIR`）。
- 另外設定：`CLAUDE_CONFIG_DIR`（Plugin 專屬）、`ANTHROPIC_BASE_URL`、`ANTHROPIC_MODEL` 與所有 `ANTHROPIC_DEFAULT_*_MODEL`、`CLAUDE_CODE_SUBAGENT_MODEL`(+`_FORCE`)、`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`、`DISABLE_TELEMETRY=1`、`DISABLE_ERROR_REPORTING=1`、`DISABLE_AUTOUPDATER=1`、`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`、`QWEN_PLUGIN_DEPTH=1`、`QWEN_PLUGIN_JOB_ID`；`gateway.disableExperimentalBetas=true` 時加 `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1`。
- 認證只設定一個：`authType=bearer` → `ANTHROPIC_AUTH_TOKEN`；`authType=x-api-key` → `ANTHROPIC_API_KEY`。
- 縱深防禦：若 init 事件回報的模型不是要求的模型，或暴露了 profile 以外的工具，立即終止並標記為隔離失敗。

## 7. 權限 profile

| | read-only | write |
|---|---|---|
| 存在的工具（`--tools`） | `Read`、`Glob`、`Grep` | `Read`、`Glob`、`Grep`、`Edit`、`Write`、`Bash` |
| 允許 | 同上 | 檔案編輯：有 `--scope` 時 `Edit(<glob>)`/`Write(<glob>)`，否則 `Edit`/`Write`；Bash 只允許 `security.allowedBashCommands` |
| 拒絕 | `Bash Edit Write NotebookEdit WebFetch WebSearch Agent Task` | `security.deniedBashCommands`、受保護路徑（`.git/**`、`.claude/**`、`.mcp.json`、`.qwen-plugin.json`、`.gitmodules`、`.github/workflows/**`）、`WebFetch WebSearch Agent Task NotebookEdit` |
| Sandbox（`runtime.sandbox=true`） | 啟用、不可寫入、不可讀取狀態目錄、網路只允許 `allowedNetworkDomains`（預設無） | 啟用、只可寫入工作目錄（`denyWrite` 排除受保護路徑，以及有 `--scope` 時範圍外的既有項目；sandbox 關閉且有 scope，或需排除的路徑超過 1000 個時，不提供 Bash）、不可讀取狀態目錄、網路同左；`failIfUnavailable: true`、`allowUnsandboxedCommands: false` |

`--permission-prompts none` 使所有未被允許的操作自動拒絕。

## 8. Worktree 流程

1. `--worktree`：確認是 git repo 且 HEAD 存在。
2. 主工作目錄有未提交修改時，**拒絕並列出修改**，要求使用者選擇 `--include-uncommitted`（以 binary patch + 複製未追蹤的一般檔案帶入 worktree，並做一個 snapshot commit 作為 base）或 `--exclude-uncommitted`（只用 HEAD）。使用者的工作目錄不會被修改。
3. 建立 branch `<branchPrefix><job-id>` 與 worktree `<root>/<job-id>`（`git worktree add -b`）；branch 或路徑已存在則拒絕。
4. Agent 在 worktree 中執行；`--restricted` 與 sandbox 將寫入限制於 worktree。
5. 完成後：`diff.patch` 與 `diffStat` 以 base commit 計算；`worktree.autoCommit=true` 且狀態為 `completed` 時，在 job branch 上 commit（確認目前 branch 等於預期 branch，且絕不在 main/master 上 commit；`--no-verify`，不執行 repo hooks）。
6. 產生合併建議：比對 job branch 與目前 branch 的變更重疊，並以 `git merge-tree --write-tree` 試算衝突（不動工作目錄）。**Plugin 從不 merge、不 push。**
7. 清理：`/qwen:jobs --cleanup <job-id> [--delete-branch] [--discard-ignored]` 只移除 Plugin 建立的乾淨 worktree（不使用 `--force`；含 git-ignored 檔案時預設拒絕），branch 只用 `git branch -d`（僅刪除已合併的 branch）。

Plugin 自己執行的 git 指令一律加上 `-c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.pager=cat`，diff 另加 `--no-ext-diff --no-textconv`；環境中移除 Gateway Key 與 `ANTHROPIC_*`，避免 repo 設定觸發外部程式。

## 9. 結果建構

`src/results/result.mjs`：**事實**與**模型自述**分開。

- `files_changed`：Runtime 執行前後的 git 快照比對（HEAD + 每個髒檔案的內容雜湊）；worktree Job 則以 base commit 計算；非 git 目錄比對執行前後的檔案中繼資料（上限 20000 個檔案，略過 `node_modules`，並在 `files_source` 註明），超過上限時退回 Write/Edit 工具事件並標示可能不完整（`files_source`）。附 `added`/`removed` 行數。
- `change_state`：`changed`、`none`、`unknown`、`not-allowed`（唯讀）。寫入任務完成但沒有改檔時，結果標題會直接顯示 `NO FILES CHANGED`，不顯示完成圖示。
- `out_of_scope_files`：超出 `--scope` 或觸及受保護路徑的變更；寫入 Job 因此標為 `failed`，不自動 commit。
- `tests`：只來自 Runtime 實際執行的 Bash 工具事件（指令符合測試指令樣式時），解析 exit code 與 node/jest/vitest/pytest/cargo 的通過/失敗數。被拒絕的指令、`--help` 等不算；經 pipe 或 `||` 的指令 exit code 記為 unknown。`passed`/`failed`/`last_run_succeeded` 取最後一次執行。
- `git`：branch、worktree、base_commit、commit、merge 建議。
- `permission_denials`：Runtime 回報被拒絕的工具呼叫。
- `warnings`：例如 in-place 修改、唯讀 Job 期間工作目錄被他人修改、報告提到測試但實際未執行、超出 scope。
- `agent_report`：模型自行宣稱的 CHANGES / TESTS，標註 `"self-reported by the model; not verified"`，**從不作為證據**。
- `summary`、`verdict`、`findings`、`remaining_tasks`：從最終報告解析（盡力而為）。
- `review_required` 永遠為 `true`。

## 10. 回傳模式

| 模式 | 回傳給主 Claude Agent 的內容 |
|---|---|
| `full` | 事實 + 完整 Agent 最終訊息 + diff（各自截斷至 `results.maxOutputChars`） |
| `summary`（預設） | 事實 + SUMMARY / VERDICT / FINDINGS / REMAINING；不含 diff 與完整訊息 |
| `local` | 只有狀態與數量（變更檔數、是否執行測試、警告數）及本機 `result.json` 路徑；內容不進入對話 |

Qwen 輸出一律包在 `<qwen-output>` 內並標示為不可信資料。主 Agent 若使用 Anthropic 官方模型，回傳的內容仍可能被送到 Anthropic。

## 11. 遞迴防護

- Runtime 子程序設定 `QWEN_PLUGIN_DEPTH=1`；`prepareJob` 遇到此變數一律拒絕建立 Job，edit-guard hook 也會直接略過。
- 子程序使用 Plugin 專屬的 `CLAUDE_CONFIG_DIR`，使用者安裝的 Plugin（包括本 Plugin 與 Codex）不會被載入；`--setting-sources ""`、`--strict-mcp-config`、`--disable-slash-commands` 進一步關閉設定、MCP 與 skills。`/qwen:doctor` 會檢查該目錄沒有安裝任何 Plugin。
- 寫入模式下 `Bash(claude *)` 被拒絕；`Agent`/`Task` 工具被拒絕。

## 12. 委派機制

- 主 Agent 透過內部 skill `qwen-delegation` 得知何時應使用 Qwen，並以 subagent `qwen:qwen-agent` 委派。
- 主 Agent 可依 skill 的指引選擇 `effort`（困難的唯讀任務用 `medium` / `high`）與 `model`（只取自 `models --json`）；使用者指定的值優先。這是 Prompt 層的指引，Plugin 只驗證 `effort` 的列舉值與模型 ID 格式，不在清單內的模型只產生警告。`qwen:qwen-agent` 只轉交指定的模型，不自行挑選。
- Subagent 只有 Bash 工具，將 envelope 以 stdin 傳給 `qwen-companion.mjs task --envelope-stdin`。目前讀取的 envelope 欄位：

| 欄位 | 型別 | 對應 |
|---|---|---|
| `kind` | string | task / implement / fix / rescue / test / review / adversarial-review |
| `task` | string | 任務描述（可與命令列文字合併） |
| `permission_mode` | `"read-only"` \| `"write"` | |
| `model` | string | |
| `worktree` | `true` 或現有 worktree 路徑字串 | |
| `include_uncommitted` | boolean | `true` → include，`false` → exclude |
| `allowed_file_scope` | string[] | 等同 `--scope` |
| `return_mode` | `full` \| `summary` \| `local` | |
| `coding_standards` | string | |
| `architecture_constraints` | string | |
| `acceptance_criteria` | string \| string[] | |
| `test_requirements` | string \| string[] | |

- 命令列旗標優先於 envelope 欄位。
- **尚未支援**：`task_id`、`project_root`、`working_directory` 欄位目前被忽略（Job ID 由 Plugin 產生；工作目錄取 companion 的 `process.cwd()`）。
- Prompt 由 `buildTaskPrompt` 組成，包含 Task、Environment（project root、working directory、branch、permission mode、model）、Allowed file scope、Coding standards、Architecture constraints、Acceptance criteria、Test requirements 與固定格式的最終報告。系統防護文字由 `--append-system-prompt` 加入。

## 13. 已驗證的 Runtime 行為（Claude Code 2.1.347）

以下事實已以 Claude Code 2.1.347 + 本機 Mock Anthropic Gateway 實驗驗證：

- 可以在 Claude Code Session 內部啟動 headless `claude -p --output-format stream-json --verbose` 子程序。子程序環境變數由 allow-list 建立，因此父程序的 `CLAUDECODE`、`CLAUDE_CODE_SESSION_ID` 等不會被繼承。
- 設定 `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` 時，所有請求都送到 Gateway，並帶 `Authorization: Bearer`；init 事件顯示 `apiKeySource: "none"`（沒有使用 Anthropic 登入）。使用隔離的 `CLAUDE_CONFIG_DIR` 時，使用者安裝的 Plugin（例如 Codex）不會在子程序中載入，只有 Claude Code 內建 Plugin。
- 多輪工具呼叫（Glob → Bash → 最終回答）可透過 Gateway 運作，使用 SSE 串流。
- `--restricted` 將檔案工具限制在工作目錄內（寫入 `/tmp` 被拒絕）。
- `--bare` **不採用**：官方文件只保證該模式使用 `ANTHROPIC_API_KEY`/`apiKeyHelper`，且實驗中 Write 工具消失。
- `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`：Agent 執行的 Bash 指令**看不到** `ANTHROPIC_AUTH_TOKEN`（設為 `0` 時看得到）。此設定會強制權限模式為 default，因此 allowedTools 必須明確列出（Plugin 確實明確列出）。
- `--permission-prompts none`：所有未被允許的操作自動拒絕。`Bash(git push *)` 之類的拒絕規則有效；複合指令的每一段都必須被允許。
- 路徑規則 `Edit(src/admin/**)` / `Write(...)` 可強制 Allowed File Scope（範圍外的寫入被拒絕）。
- 以 `--settings '{"sandbox":{...}}'` 啟用 sandbox：網路被封鎖（`deny network-outbound`），工作目錄內可寫入。
- `--session-id <uuid>` 後以 `--resume <id>` 可延續同一個 session（相同 ID）。
- 錯誤的 Key → result 事件 `is_error: true`、`api_error_status: 401`，文字為誤導性的 "Not logged in · Please run /login"（Plugin 會翻譯成「Gateway 拒絕 API Key」）。Gateway 關閉 → ECONNREFUSED 錯誤，exit 1。SSE 中途斷線 → ECONNRESET 錯誤，exit 1。未觀察到任何 fallback 到其他端點。
- result 事件的 `subtype` 在 `is_error: true` 時仍可能是 `"success"` → Plugin 以 `is_error` 判斷。
- 對程序群組送 SIGTERM 可乾淨地停止子程序，不留下殘留程序。
- `--max-turns N` 有效（`subtype: error_max_turns`），雖然沒有出現在 `--help` 中；Plugin 另外自行計數回合並在超出時終止作為後備。`--agents` 的 `maxTurns` 不會限制主 Agent。
- 官方文件（code.claude.com）說明 Anthropic 不支援透過 Gateway 將 Claude Code 導向非 Claude 模型——相容性屬於 best-effort，由 `/qwen:doctor` 驗證。
- Plugin `userConfig` 中的 sensitive 值只會提供給 hook 程序，因此本 Plugin 使用自己的 Keychain 儲存；Key 透過 macOS 原生隱藏輸入對話框（osascript）或隱藏 TTY 輸入，從不經過對話。

**真實 Gateway**：2026-12-15 以真實 Gateway + `qwen4:35b-a3b`（macOS、Claude Code 2.1.347） 執行 `/qwen:doctor`，SSE、工具呼叫、多輪結果、約 6k token context 與唯讀強制全部通過；`count_tokens` 不支援（非必要）；未知模型回傳 403。更大的 context 尚未驗證。

SSE 中斷時，Claude Code 會在重試後對**同一個** Gateway 改用非串流請求；若因此復原，結果會附警告。HTTP 401 回報為 Key 被拒絕，403 回報為請求被拒（常見原因是 Key 無權使用該模型）。
