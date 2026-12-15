# qwen-plugin-cc

在 Claude Code 中把開發任務委派給**你自己 AI Gateway 上的 Qwen 模型**——不用離開 Claude Code、不用切換主要模型、不用直接連 Ollama。

主 Session 繼續使用 Opus / Sonnet；當你輸入 `/qwen:task`（或主 Agent 自行決定委派）時，Plugin 會啟動一個**獨立、隔離的 Coding Agent**（Claude Code headless runtime），它的所有模型請求只送往你設定的 Gateway。Qwen 可以讀取與搜尋程式碼、修改檔案、執行測試、使用 git worktree，並把**可驗證的結構化結果**交回主 Agent。

> 設計靈感來自 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)（Apache-2.0），但未複製其程式碼。

> 版本 0.1.0，尚未發佈。核心流程已於 2026-12-15 以真實 Gateway + `qwen4:35b-a3b`（macOS、Claude Code 2.1.347） 實測；Linux 與大型任務尚未驗證。詳見下方「驗證狀態」。

## 需求

- Claude Code **>= 2.1.259**（已驗證 2.1.347）
- Node.js **>= 20.3**
- macOS 或 Linux（Linux 的 sandbox 需安裝 `bubblewrap` 與 `socat`；安全儲存 Key 需 `secret-tool`，否則使用環境變數）
- git（worktree 與結果追蹤）
- 一個相容 Anthropic Messages API（`POST /v1/messages`，含 SSE 與 tool calling）的 Gateway 及其 API Key

## 安裝

```text
/plugin marketplace add neccohuang/qwen-plugin-cc
/plugin install qwen@qwen-plugin-cc
/reload-plugins
/qwen:setup https://your-gateway
```

`/qwen:setup` 會要求 Gateway URL 與 API Key（Token），**不使用 `/login`**。Key 會在 macOS 原生的隱藏輸入對話框（或終端機的隱藏輸入）中輸入，存進 Keychain / libsecret，永遠不經過對話、不出現在 Prompt。接著執行 `/qwen:doctor` 驗證 Gateway 的 SSE、tool calling 與端到端 Agent 執行。

從本機原始碼安裝：

```text
/plugin marketplace add /absolute/path/to/qwen-plugin-cc
/plugin install qwen@qwen-plugin-cc
/reload-plugins
```

開發時也可以直接 `claude --plugin-dir ./plugins/qwen`（見 `docs/DEVELOPMENT.md`）。

## 指令

> 旗標必須放在描述**之前**（例如 `/qwen:fix --write 修復登入錯誤`）。寫在描述中的旗標只會被視為文字，避免無意間授予寫入權限。

| 指令 | 功能 |
|---|---|
| `/qwen:setup [<url>] [--model <id>] [--set-key] [--allow-http-loopback] [--auth-type bearer\|x-api-key]` | 設定 Gateway URL 與 API Key、探索模型、檢查 Runtime |
| `/qwen:doctor [--quick] [--model <id>]` | 診斷設定、憑證、隔離、Gateway（auth / 非串流 / SSE / tool calling / tool result / 取消 / 錯誤處理 / context）與端到端 Agent 執行 |
| `/qwen:models` | 列出可用模型（Gateway 有 `GET /v1/models` 時自動探索） |
| `/qwen:model <id>` | 設定預設 Qwen 模型（不影響主 Claude 模型） |
| `/qwen:config [show\|keys\|get\|set\|reset\|delete-key]` | 查看與管理設定 |
| `/qwen:task <描述>` | 一般開發任務（預設唯讀，加 `--write` 才能修改） |
| `/qwen:implement --write <描述>` | 實作功能 |
| `/qwen:fix --write <描述>` | 修復 Bug |
| `/qwen:test [--write] <描述>` | 撰寫或執行測試（執行測試需要 `--write`） |
| `/qwen:rescue [--write] <描述>` | 深入分析與修復複雜問題 |
| `/qwen:review [--base <ref>] [重點]` | 唯讀程式碼審查（未提交修改，或分支差異） |
| `/qwen:adversarial-review [--base <ref>] [重點]` | 唯讀對抗式程式碼與架構審查 |
| `/qwen:status [job-id] [--all] [--wait]` | 查詢任務狀態與最近事件 |
| `/qwen:result [job-id] [--full] [--json]` | 取得任務結果 |
| `/qwen:cancel [job-id]` | 取消任務（終止整個程序樹） |
| `/qwen:resume [--job-id <id>] <後續指示>` | 延續先前任務的 Agent session |
| `/qwen:jobs [--all] [--cleanup <job-id> [--delete-branch] [--discard-ignored]]` | 列出目前及歷史任務；清理乾淨的 worktree（含 git-ignored 檔案時會拒絕，除非加 `--discard-ignored`） |
| `/qwen:help` | 使用說明 |

### 任務旗標

| 旗標 | 說明 |
|---|---|
| `--write` / `--read-only` | 權限模式（預設 `read-only`；review 類永遠唯讀） |
| `--background` / `--wait` | 立即返回 / 前景等待（預設等待最多 540 秒，之後在背景繼續） |
| `--worktree` | 在新的 git worktree + branch 中執行（平行安全） |
| `--include-uncommitted` / `--exclude-uncommitted` | 主工作目錄有未提交修改時，是否帶入 worktree（必須擇一） |
| `--worktree-path <path>` | 使用此 repo 現有的 linked worktree；必須沒有未提交修改，且 Plugin 不會在其中自動 commit |
| `--model <id>` | 本次使用的模型 |
| `--timeout <秒>` | 30–86400 |
| `--max-turns <n>` | 1–500（預設 150；一次模型回應算一回合） |
| `--effort auto\|low\|medium\|high\|xhigh\|max` | 思考深度。預設 `auto`：審查用 `high`，其他任務用 `low` |
| `--scope <glob>` | 允許修改的檔案範圍（可重複；由權限規則與 sandbox 強制，超出範圍的新檔案會使 Job 失敗） |
| `--base <ref>` | review 時審查 `<ref>...HEAD` |
| `--return-mode full\|summary\|local` | 回傳給主 Agent 的內容量 |
| `--resume` + `--job-id <id>` | 延續指定 Job 的 session |
| `--wait-seconds <n>` | 前景等待秒數 |
| `--json` | 輸出 JSON |
| `--coding-standards <text>`、`--architecture <text>`、`--acceptance <text>`（可重複）、`--test-requirements <text>`（可重複） | 委派細節 |

## 範例

```text
/qwen:task 分析目前專案架構
/qwen:implement --write 實作會員管理 API
/qwen:review 檢查目前未提交的程式碼
/qwen:adversarial-review 檢查登入及權限驗證是否存在安全漏洞
/qwen:rescue --write 修復目前測試失敗的原因
/qwen:task --background --worktree 實作會員通知功能
/qwen:task --model qwen4:35b-a3b 重構資料庫存取層
/qwen:status
/qwen:result job-123
/qwen:cancel job-123
```

> `/qwen:task --model qwen4:35b-a3b 重構資料庫存取層` 預設為唯讀（只會分析與提出方案）；要實際修改請加 `--write`。Job ID 的實際格式類似 `job-mj3k9x2a-1f2e`，指令也接受唯一的前綴。

## 建議用法：Vibe coding 與驗證

**Vibe coding**（讓 Qwen 寫程式）

1. 先 `git init` 並 commit 一次。沒有 git 就沒有 diff、worktree 隔離，也無法還原。
2. 每次只交付一小塊（約 1–3 個檔案），完成後再用 `/qwen:resume` 繼續下一塊。一次要求整個網站時，Qwen 可能把程式寫在隱藏的思考裡而沒有產出。
3. 一般使用 `/qwen:implement --write <描述>`；想保留主目錄不動時加 `--worktree`。
4. 在描述中寫清楚驗收條件。

**驗證**（讓 Qwen 檢查別人寫的程式）

1. `/qwen:review`：檢查未提交的修改；`--base main`：檢查整個分支；`/qwen:adversarial-review`：專找漏洞。三者都無法修改檔案。
2. 要實際跑測試：`/qwen:test --write --worktree 執行測試並回報結果，不要修改程式`。執行指令需要 `--write`，放在 worktree 中可避免動到你的檔案。
3. 同一個模型寫的程式，最好由另一個模型審查（Qwen 寫、Claude 或 Codex 審，或反過來）。測試通過不代表功能完整，網頁請實際打開看過。

**需要 Qwen 自己啟動網站檢查時**：`/qwen:config set runtime.allowLocalServer true`（預設關閉）。開啟後，Qwen 執行的程式也能連到你電腦上的其他本機服務，例如資料庫；對外網路仍封鎖。用完建議設回 `false`。

**自架模型**：`runtime.maxConcurrentJobs` 建議維持 `1`。多個長時間的生成同時執行，可能讓模型伺服器中途斷線。

## 自動委派

除了手動指令，Plugin 提供 subagent **`qwen:qwen-agent`** 與內部 skill `qwen-delegation`，讓主 Claude Agent 能自行決定把工作交給 Qwen。例如你對 Opus 說：

> 你負責設計整個系統架構，Codex 負責核心商業邏輯，Qwen 負責管理後台、CRUD API 及單元測試。

主 Agent 可以拆分任務，透過 `qwen:qwen-agent` 送出包含任務描述、允許的檔案範圍、程式風格、架構限制、驗收條件、測試要求、權限模式、是否使用 worktree 的委派內容；之後查詢進度、取得結果、審查 diff，並以 `/qwen:resume` 要求修正。**合併永遠由你或主 Agent 在你的同意下手動進行**——Plugin 從不 merge、不 push。

`qwen:qwen-agent` 只有 Bash 工具，只負責把委派內容轉交給 Plugin，本身不修改程式碼。為避免衝突：同一工作目錄同時只能有一個 in-place 寫入 Job；平行寫入請使用 worktree；主 Agent 要編輯正被 Qwen 修改的目錄時，hook 會先詢問你。子 Agent 無法再次呼叫 Qwen（遞迴防護）。

## 結果

結果中的**事實**來自實際程序：修改的檔案與 diff 來自 git（非 git 目錄則比對執行前後的檔案，沒有 diff）、測試結果來自 Agent 實際執行的指令輸出、被拒絕的工具呼叫來自 Runtime。模型自己的描述另外放在 `agent_report`，標示為未驗證。寫入 worktree 的 Job 會在自己的 branch 上 commit，並附上衝突分析與合併建議。

## 隱私

- Plugin 不收集 telemetry、不連線到 Gateway 以外的任何服務、不使用雲端或 SaaS。
- Qwen Agent 的所有模型請求只送往你的 Gateway；子程序不繼承你的 Anthropic 登入，失敗時不會 fallback 到任何官方模型。
- **但是**：交回主 Claude Agent 的結果是對話的一部分，若主 Agent 使用 Anthropic 官方模型，這些內容**可能會被送到 Anthropic**。`qwen:qwen-agent` subagent 本身也在 Claude 模型上執行，因此委派內容同樣會經過 Anthropic。若程式碼不得離開本機：
  - `--return-mode local`：只回傳狀態與數量，完整結果留在本機 `~/.config/qwen-plugin/jobs/<job-id>/result.json`。
  - `--return-mode summary`（預設）：只回傳摘要與事實，不含 diff 與完整輸出。
  - 也可在專案的 `.qwen-plugin.json` 設定 `results.returnMode`，但只能比全域設定更嚴格。
- **本系統不是完全離線的**。除非主 Agent、子 Agent 與所有工具都受到實際的網路隔離，否則不應如此宣稱。

安全設計詳見 `docs/SECURITY.md`。

## 驗證狀態

| 類別 | 項目 |
|---|---|
| **實測**（真實 Gateway + `qwen4:35b-a3b`，macOS） | `/qwen:setup`、`/qwen:doctor` 全部探測、修 bug 並跑測試、`--scope` 寫入、唯讀 review、兩個 worktree 同時修改同一檔案、resume、取消（無殘留程序）、`local` 回傳模式、與 Codex Plugin 同時載入。皆為小型測試專案 |
| **Mock 測試**（真實 Claude Code 2.1.347 + 本機 Mock Gateway） | Runtime 隔離、檔案範圍與受保護路徑（含測試程式碼的越界寫入）、sandbox 網路封鎖、Agent 的 Bash 看不到 Token、錯誤 Key / Gateway 斷線 / SSE 中斷（無 fallback）、max turns、併發佇列、slash command 參數展開、Plugin 安裝與移除（隔離的設定目錄） |
| **未驗證** | Linux（secret-tool、sandbox）、大型專案與長時間任務、實際重開機後的恢復、由 `qwen:qwen-agent` 主動委派的實際對話、`--worktree-path` 的端到端流程 |
| **尚未實作** | OpenCode runtime provider、任務依賴關係、自動審查流程 |

完整的驗收矩陣見 `PLAN.md`。

## 文件

- `PLAN.md`：階段計畫、狀態與驗收測試矩陣
- `docs/ARCHITECTURE.md`：架構與已驗證的 Runtime 行為
- `docs/SECURITY.md`：威脅模型、控制措施與限制
- `docs/CONFIGURATION.md`：設定 schema、憑證、環境變數
- `docs/DEVELOPMENT.md`：開發與測試
- `docs/TROUBLESHOOTING.md`：疑難排解

## 授權

Apache-2.0。本專案的設計受 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)（Apache-2.0）啟發，但未複製其程式碼。

Anthropic 官方文件說明不支援透過 Gateway 讓 Claude Code 使用非 Claude 模型；本 Plugin 的相容性屬 best-effort，請以 `/qwen:doctor` 驗證你的 Gateway 與模型。
