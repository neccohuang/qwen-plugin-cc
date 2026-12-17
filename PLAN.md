# PLAN — qwen-plugin-cc

本文件是專案的實作計畫與驗收標準，依據 `qwen.md`（需求文件）撰寫。架構若有調整，必須同步更新本文件與 `docs/`。

最後更新：2026-12-17（版本 0.5.1，已推送至 `origin/main`；未建立 git tag）

## 狀態圖例

| 標記 | 意義 |
|---|---|
| ✅ done | 已實作並驗證；標示「真實」者已以真實 Gateway + `qwen4:35b-a3b` 實測 |
| 🧪 mock-tested | 行為已以真實 Claude Code CLI + Mock Gateway 驗證，未另外以真實 Gateway 驗證 |
| ⚠️ not verified | 程式碼已實作，但尚未有自動化測試或實際執行驗證 |
| ⏳ todo | 尚未實作 |

> 核心流程已於 2026-12-15 以真實 Gateway + `qwen4:35b-a3b`（macOS、Claude Code 2.1.347） 在小型測試專案上實測。Linux、大型專案與長時間任務尚未驗證。

## 技術決策摘要

| 決策 | 選擇 | 理由 |
|---|---|---|
| Agent Runtime | Claude Code headless（`claude -p --output-format stream-json`），由獨立子程序執行 | 已實驗驗證可從 Claude Code Session 內啟動、可完全導向 Gateway、具備完整工具與權限系統；不需自行開發 Coding Agent |
| 替代 Runtime | `opencode` provider 介面保留，**尚未實作**（fail closed） | Claude Code runtime 已滿足需求；介面可替換 |
| 語言 | Node.js ≥ 20.3、ESM `.mjs` + `// @ts-check`（JSDoc 型別） | 零建置步驟、零 runtime 相依；Plugin 安裝時只複製 `plugins/qwen/` |
| 相依套件 | 零 runtime dependencies | 降低供應鏈風險 |
| 持久化 | 本機 JSON / JSONL 檔案（`~/.config/qwen-plugin/`） | 不需資料庫或 daemon |
| 背景任務 | 每個 Job 一個 detached worker 程序 | 不阻塞 Claude Code Session；以 PID + 啟動時間 + 命令標記驗證身分 |
| 認證 | macOS Keychain / Linux libsecret (`secret-tool`) / 環境變數 | Key 從不經過對話、Prompt 或命令列參數 |
| `--bare` | **不採用** | 文件只保證 `ANTHROPIC_API_KEY`/`apiKeyHelper`；實驗中 Write 工具消失 |

## Phase 1：核心 MVP

| 項目 | 狀態 | 實作位置 / 說明 |
|---|---|---|
| Marketplace + Plugin manifest | ✅ done | `claude plugin validate` 通過；使用者實際安裝成功；隔離設定目錄中的安裝與移除通過 |
| Slash commands（skills） | ✅ done | `plugins/qwen/skills/<command>/SKILL.md`；`$ARGUMENTS` 經含 session ID 分隔符的 quoted heredoc 由 stdin 傳入；`/qwen:setup` 於真實 Session 執行過，`/qwen:task` 展開經 Mock 確認 |
| Gateway URL 設定（HTTPS 強制、loopback 例外） | 🧪 mock-tested | `src/config/config.mjs` `checkGatewayUrl` |
| API Key 安全儲存（Keychain / secret-tool / env） | ✅ done（macOS 真實；Linux ⚠️ 未驗證） | `src/credentials/credentials.mjs`；隱藏輸入對話框 |
| 模型選擇、自動探索（`GET /v1/models`） | 🧪 mock-tested | `src/commands/config.mjs`、`src/gateway/client.mjs` `listGatewayModels` |
| Gateway 相容性探測（auth / non-stream / SSE / tool calling / tool result / cancel / error / context） | 🧪 mock-tested | `src/gateway/client.mjs` `runProbes`；`/qwen:doctor` |
| Runtime 端到端探測（Glob/Read + 唯讀強制） | 🧪 mock-tested | `src/commands/doctor.mjs` `runtimeEndToEnd` |
| Agent Runtime 啟動與隔離 | ✅ done（Mock） | `src/runtime/providers/claude-code.mjs`；見 `docs/ARCHITECTURE.md`「已驗證的 Runtime 行為」 |
| `/qwen:setup` | 🧪 mock-tested | 要求 URL + Token，不使用 `/login` |
| `/qwen:doctor` | 🧪 mock-tested | |
| `/qwen:models`、`/qwen:model` | 🧪 mock-tested | |
| `/qwen:research`（讀網頁）、`/qwen:download`（下載）；無搜尋 | 🧪 mock-tested，另以真實 Gateway 各實測一次（拆分前） | `src/web/`、`scripts/web-tools-server.mjs` |
| 大量下載（`process_file`、`list_file`） | ✅ 真實 Qwen + 仿 Cocos 本機網站：208/208；真實遊戲未驗證 | `src/web/tools.mjs` |
| `--login` 獨立 Chrome 視窗 | 🧪 以真實 Chrome + 本機網站測試；真實會員網站未驗證 | `src/web/login-browser.mjs`、`src/web/chrome.mjs` |
| Chrome 對外連線代理、登入狀態的跨網站同意 | 🧪 以真實 Chrome + 本機網站測試攻擊情境；真實會員網站與使用者實際點選未驗證 | `src/web/egress-proxy.mjs`、`src/web/login-consent.mjs` |
| Qwen 提問與回答（`needs_help`、`answer`） | ✅ Mock；真實 Qwen 網頁任務 1 次成功（程式任務與真實 Claude 自動回答未驗證） | `src/prompts/builder.mjs`、`src/jobs/launcher.mjs`、`src/web/progress.mjs` |
| `/qwen <想做的事>` 自然語言入口 | ✅ 以真實 Claude + Gateway 實測（各類一次）；無自動化測試 | `skills/qwen/SKILL.md`、`src/cli/envelope.mjs` |
| `--allow-domain` 單一任務網域許可 | 🧪 mock-tested；按下「允許」的流程未實測 | `src/permissions/domain-approval.mjs` |
| `/qwen:task`、`/qwen:implement`、`/qwen:fix`、`/qwen:test`、`/qwen:rescue` | 🧪 mock-tested | `src/commands/tasks.mjs`、`src/jobs/launcher.mjs` |
| `/qwen:review`、`/qwen:adversarial-review`（強制唯讀） | 🧪 mock-tested | 唯讀 profile 只存在 Read/Glob/Grep 工具 |
| `/qwen:config`、`/qwen:help` | 🧪 單元測試 | |
| 基本權限管理（read-only / write profile、Bash allow/deny、路徑 scope、受保護路徑、sandbox） | ✅ done（Mock） | `src/permissions/profiles.mjs` |
| 結構化任務結果（事實來自 git 與工具事件） | 🧪 mock-tested | `src/results/result.mjs`、`src/jobs/worker.mjs` |
| 回傳模式 full / summary / local | ✅ done（真實） | `src/cli/render.mjs`；專案設定只能更嚴格 |
| 遞迴防護 | ✅ done（Mock） | `QWEN_PLUGIN_DEPTH` + 隔離的 `CLAUDE_CONFIG_DIR` + `Bash(claude *)` deny |
| 單元 / 整合測試 | ✅ done | 321 個單元測試、51 個整合測試全數通過（2026-12-17） |
| 安裝及使用文件 | ✅ done | `README.md`、`docs/*.md` |

## Phase 2：背景任務及 Worktree


| 項目 | 狀態 | 實作位置 / 說明 |
|---|---|---|
| 背景任務（`--background`） | 🧪 mock-tested | `src/jobs/launcher.mjs` `spawnWorker`（detached、獨立 process group） |
| 前景等待（`--wait`，預設最多 540 秒後轉背景） | 🧪 mock-tested | `src/commands/tasks.mjs`；低於 Claude Code Bash 工具 10 分鐘上限 |
| Job Queue（FIFO） | 🧪 mock-tested | `src/jobs/store.mjs` `tryAcquireSlot` |
| 併發限制（預設 1） | 🧪 mock-tested（e2e「concurrency limit queues the second job」） | `runtime.maxConcurrentJobs`（1–16） |
| Job Status / 即時事件 | 🧪 mock-tested | `events.jsonl`；`/qwen:status` |
| Job Result | 🧪 mock-tested | `result.json`、`diff.patch`；`/qwen:result` |
| Job Cancellation（驗證 PID 身分後終止整個程序樹） | ✅ done（Mock） | `src/jobs/process.mjs` `terminateVerified`；實驗確認 SIGTERM 後無殘留程序 |
| Timeout | 🧪 mock-tested（e2e「a job that exceeds --timeout…」：終止程序樹、保留變更、不 commit） | `runtime.timeoutSeconds` / `--timeout`，最短 30 秒 |
| Max turns（CLI `--max-turns` + Plugin 自行計數作為後備） | ✅ done（Mock） | |
| Session Resume（`--session-id` → `--resume`） | ✅ done（Mock；e2e「resume continues the same agent session」、「resume keeps an effort the user chose…」） | `/qwen:resume`、`--resume --job-id` |
| 程序異常終止偵測（`interrupted` reconciliation，先停止殘留 Agent） | 🧪 單元測試（真實程序 SIGKILL）；實際重開機 ⚠️ 未驗證 | `src/jobs/store.mjs` `reconcile` |
| 歷史結果查詢與清理（保留最近 200 筆已結束 Job） | 🧪 單元測試 | `pruneHistory`；`--cleanup` 拒絕髒的或含 ignored 檔案的 worktree |
| Git Worktree 自動建立（獨立 branch） | 🧪 mock-tested | `src/worktree/worktree.mjs` `createJobWorktree` |
| 指定現有 Worktree（`--worktree-path`） | 🧪 單元測試 | `useExistingWorktree`；必須乾淨，不自動 commit |
| 未提交修改處理（`--include-uncommitted` / `--exclude-uncommitted`，否則拒絕） | 🧪 單元測試；exclude 真實 | |
| 自動 commit 於 job branch、合併建議與衝突偵測（`git merge-tree`） | ✅ done（commit 真實；衝突分析為單元測試） | `commitJobChanges`、`mergeAdvice`；絕不自動 merge / push |
| 同一 checkout 不允許兩個寫入 Job | 🧪 mock-tested（e2e「only one write job per checkout…」：含同時啟動與子目錄） | `prepareJob`；檢查與建立在同一把鎖內 |
| 動態進度列 | 🧪 mock-tested（`claude plugin test`；另以假 Job 在真實終端機 2.1.351 確認顯示、更新與消失）；真實 Qwen 任務、桌面版與舊版 Claude Code ⚠️ 未驗證 | `hooks/progress.mjs`、`src/jobs/progress.mjs` |
| 主 Agent 編輯衝突提示 Hook | 🧪 手動執行確認 | `hooks/hooks.json` + `scripts/edit-guard-hook.mjs`（fail-open） |

## Phase 3：多 Agent 協作

| 項目 | 狀態 | 說明 |
|---|---|---|
| Claude 主動委派（subagent `qwen:qwen-agent` + 內部 skill `qwen-delegation`） | ✅ 單次實測（下載任務）；多 Agent 協作未驗證 | subagent 只有 Bash 工具，將 envelope（純文字欄位）交給 `qwen-companion.mjs task --envelope-stdin` |
| 主 Agent 自行選擇 `effort` / `model` | ⚠️ not verified（僅為 skill 指引，未以真實對話測試） | `skills/qwen-delegation`、`skills/qwen`、`agents/qwen-agent.md` |
| 委派 envelope（scope、acceptance、test requirements、coding standards、architecture） | ⚠️ not verified | `src/commands/tasks.mjs`；已知缺口見下方 |
| 多模型路由（每個 Job 指定 `--model`） | ⚠️ not verified | 只支援單一 Gateway 下的多模型 ID |
| Codex 與 Qwen 協作 | ⏳ todo | 目前僅依靠主 Agent 自行協調；無自動化流程 |
| 任務範圍管理（`--scope`） | ✅ done（Mock 攻擊測試 + 真實） | 檔案工具規則 + Bash sandbox `denyWrite` + 事後檢查 |
| 自動審查流程 | ⏳ todo | |
| 任務依賴關係 | ⏳ todo | |
| Worktree 衝突偵測 | 🧪 單元測試 | `mergeAdvice` |
| 安全的結果回傳策略 | ✅ done（真實） | full / summary / local |
| OpenCode runtime provider | ⏳ todo | 目前 fail closed |

## 已知缺口與後續工作

1. 委派 envelope 的 `task_id`、`project_root`、`working_directory` 被忽略：Job ID 由 Plugin 產生，工作目錄取 `process.cwd()`。
2. 唯讀模式沒有 Bash，因此 `/qwen:test` 需加 `--write` 才能執行測試。
3. `--scope` 無法事先阻止測試程式碼在範圍外**新增**檔案；事後偵測並使 Job 失敗，檔案會留下。
4. 使用者自己設定的 git filter driver（例如 Git LFS）仍會在 Plugin 的 git 指令中執行（不含 Gateway Key）。
5. Linux、大型專案、長時間任務與主動委派尚未驗證。

## 驗收測試矩陣（對應 `qwen.md` §15）

測試方式：
- **Mock 整合測試**：`tests/integration/e2e.test.mjs`，以 `tests/fixtures/mock-gateway.mjs` 取代 Gateway，需要本機安裝真實 `claude` CLI。表中以 `e2e:「…」` 標示對應的測試名稱。
- **實驗**：已以 Claude Code 2.1.347 + 本機 Mock Gateway 手動實驗確認（見 `docs/ARCHITECTURE.md`）。
- **真實 Gateway**：需使用者提供的 Gateway URL 與 Token，執行 `/qwen:doctor` 與實際任務。
- **手動**：在互動式 Claude Code Session 中人工操作。

| # | 情境 | 測試方式 | 目前狀態 |
|---|---|---|---|
| 1 | 原本的 Claude Code 官方模型正常使用 | 手動：安裝前後於主 Session 正常對話；子程序使用獨立 `CLAUDE_CONFIG_DIR`，不修改 `~/.claude` | 通過（安裝後主 Session 持續使用官方模型） |
| 2 | Qwen Plugin 安裝成功 | 手動：`/plugin marketplace add` → `/plugin install qwen@qwen-plugin-cc` → `/reload-plugins` | 通過（使用者實際安裝） |
| 3 | 使用者可以設定自訂 Gateway | Mock 整合測試（`setup --url` + `QWEN_GATEWAY_API_KEY`，e2e 前置步驟）；真實 Gateway | 通過（真實） |
| 4 | API Key 不會出現在 Log、Prompt 或 Git Repository | Mock 整合測試：執行 Job 後 grep `QWEN_PLUGIN_HOME`、工作目錄、事件與結果檔中的 Key；子程序 Bash 看不到 Token 已由實驗確認 | 通過（真實：以實際 Key 掃描狀態目錄、測試 repo、worktree 與本 repo，0 個檔案含有 Key） |
| 5 | Plugin 可以正確使用 `qwen4:35b-a3b` | Mock：init 事件 model 檢查 + 含冒號的 model ID；真實 Gateway | 通過（真實） |
| 6 | Qwen 可以讀取及理解專案 | Mock 整合測試（Glob/Read 工具事件）；真實 Gateway 判斷理解品質 | 通過（真實，小型專案） |
| 7 | Qwen 可以在授權後修改檔案 | e2e:「write job fixes a bug, runs tests, reports facts from git and real output」；`--write` 後由 git 偵測變更；無 `--write` 時沒有寫入工具 | 通過（真實） |
| 8 | Qwen 可以執行測試 | e2e:「write job fixes a bug…」；Bash `npm test` 工具事件 → `tests.runs` | 通過（真實） |
| 9 | Qwen 可以取得測試結果並修正錯誤 | 真實 Gateway（模型能力，Mock 只能驗證管線） | 通過（真實：修正 2 個 bug，測試另行重跑 3/3 通過） |
| 10 | Review 模式無法修改專案檔案 | e2e:「review is read-only…」+ `/qwen:doctor` 唯讀強制探測 | 通過（真實 + Mock） |
| 11 | Gateway 斷線時不會 fallback 至官方 API | e2e:「gateway down…」；Gateway 關閉 → ECONNREFUSED、exit 1；無其他端點流量 | 實驗通過 |
| 12 | Gateway API Key 錯誤時能正確處理 | e2e:「wrong API key fails cleanly…」；401 → Plugin 翻譯 "Not logged in" 為明確錯誤 | 實驗通過 |
| 13 | SSE 中斷時能正確回報錯誤 | e2e:「SSE dropped mid-stream…」；Mock `sse-drop` 模式 → ECONNRESET、Job `failed` | 通過（Mock） |
| 14 | Tool Calling 多輪互動 | Mock：Glob → Bash → final；真實 Gateway 由 `/qwen:doctor` 驗證 | 通過（真實 + Mock） |
| 15 | 任務取消後不會留下失控程序 | e2e:「background job can be cancelled…」；`slow` 模式 + `/qwen:cancel` 後檢查 `ps` | 通過（真實 + Mock） |
| 16 | Plugin 不會造成遞迴呼叫 | e2e:「recursion guard…」；`QWEN_PLUGIN_DEPTH` 拒絕；子程序 init 事件中無本 Plugin | 實驗通過（隔離設定目錄） |
| 17 | 多個 Worktree 不會互相覆蓋檔案 | e2e:「worktree job isolates changes on its own branch…」（單一 worktree）；待補：兩個 `--worktree --write` Job 平行執行 | 通過（真實：兩個 Job 同時修改同一檔案，各自只含自己的變更，main 未動） |
| 18 | Qwen Plugin 不會影響既有 Codex Plugin | 手動：同時安裝兩者；子程序中不載入 Codex（實驗確認） | 部分（兩者同時載入；未逐一執行 Codex 指令） |
| 19 | 模型切換不會影響主要 Claude Agent | 手動：`/qwen:model` 後主 Session 模型不變（Plugin 只寫自己的設定檔） | 未驗證 |
| 20 | Plugin 移除後不會破壞 Claude Code 原本的設定 | 手動：`/plugin uninstall` 後檢查 `~/.claude/settings.json` 未被修改（Plugin 從不寫入） | 通過（隔離的設定目錄；未在使用者主設定上移除） |
