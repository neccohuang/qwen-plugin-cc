# Claude Code — Qwen Plugin 開發需求

## 1. 專案目標

請開發一套可安裝於 Claude Code 的原生 Plugin，暫定名稱為 `qwen-plugin-cc`。

本專案希望達到與 OpenAI Codex Plugin for Claude Code 類似的使用體驗，讓使用者不需要離開 Claude Code，也不需要切換主要模型，就可以將開發任務委派給透過自訂 AI Gateway 提供的本地 Qwen 模型。

參考專案：

- https://github.com/openai/codex-plugin-cc

官方技術文件：

- https://code.claude.com/docs/en/plugins
- https://code.claude.com/docs/en/skills
- https://code.claude.com/docs/en/sub-agents
- https://code.claude.com/docs/en/cli-reference
- https://code.claude.com/docs/en/llm-gateway

請先完整研究參考專案及最新版 Claude Code 官方文件，確認 Plugin、Skills、Subagents、Headless Mode、Hooks、權限管理及任務委派的正確實作方式。

可以參考 Codex Plugin 的設計思想與架構，但不要無條件複製程式碼，必須確認授權及相容性。

## 2. 核心需求

使用者原本的 Claude Code 可以繼續使用官方 Opus、Sonnet 等模型。

當使用者輸入 `/qwen:task` 或其他 Qwen Plugin 指令時，由 Plugin 啟動獨立的 Coding Agent，透過自訂 Gateway 使用 Qwen 模型執行任務。

主要 Claude Agent 也必須能主動委派任務給 Qwen，不限制只能由使用者手動輸入 Slash Command。

預期架構：

```text
User
  |
Claude Code (Opus / Sonnet)
  |
  +-- Claude Native Tools
  |
  +-- Codex Plugin
  |     +-- Codex CLI
  |
  +-- Qwen Plugin
        +-- Independent Agent Runtime
              +-- Custom AI Gateway
                    +-- Ollama / oMLX
                          +-- Qwen Model
```

Qwen 必須具備真正的 Coding Agent 能力，而不只是透過 API 取得文字回應。

必須能夠：

- 理解專案架構
- 搜尋程式碼
- 讀取檔案
- 建立及修改檔案
- 執行 Shell 指令
- 執行測試
- 分析錯誤
- 自動修正 Bug
- 使用 Git
- 使用 Git Worktree
- 進行多輪推理及 Tool Calling
- 將執行結果交回主要 Claude Agent

## 3. Gateway 整合

目前已經有自行開發的 AI Gateway，不需要重新開發 Gateway，也不允許直接對外開放 Ollama 或 oMLX。

Gateway 已通過 Anthropic Messages API 的基本非串流請求測試。

目前模型名稱：

```text
qwen4:35b-a3b
```

Gateway API 規格：

```http
POST /v1/messages
Authorization: Bearer API_KEY
Content-Type: application/json
anthropic-version: 2023-06-01
```

請支援使用者自行設定：

- Gateway Base URL
- Gateway API Key
- Default Model
- Available Models
- Request Timeout
- Maximum Turns
- Maximum Concurrent Tasks
- Default Permission Mode

不得將 Gateway URL、API Key 或模型名稱硬編碼於程式中。模型名稱應支援任意合法的 Gateway Model ID，包括包含冒號的 Ollama 模型名稱。

若 Gateway 提供 `GET /v1/models`，應支援自動探索模型；若未提供，則允許手動設定模型清單。

必須驗證：

- API Authentication
- Non-streaming Response
- SSE Streaming
- Tool Calling
- Tool Result
- Multi-turn Tool Calling
- Request Cancellation
- Error Handling
- Context Management

不能只因為一般文字對話成功，就認定 Coding Agent 完全相容。

## 4. Coding Agent Runtime

優先評估使用現有 Claude Code Headless Mode 作為 Qwen Agent Runtime，避免重新實作完整 Coding Agent。

例如透過獨立子程序執行：

```bash
ANTHROPIC_BASE_URL="$GATEWAY_BASE_URL" \
ANTHROPIC_AUTH_TOKEN="$GATEWAY_API_KEY" \
ANTHROPIC_API_KEY="" \
ANTHROPIC_MODEL="$MODEL" \
ANTHROPIC_DEFAULT_OPUS_MODEL="$MODEL" \
ANTHROPIC_DEFAULT_SONNET_MODEL="$MODEL" \
ANTHROPIC_DEFAULT_HAIKU_MODEL="$MODEL" \
CLAUDE_CODE_SUBAGENT_MODEL="$MODEL" \
CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
claude --model "$MODEL" \
  -p \
  --output-format stream-json
```

以上只是參考方向，實際參數必須依照最新版 CLI 規格確認。

請特別驗證：

- Claude Code 是否允許從目前的 Claude Session 啟動獨立 Headless Session。
- Nested Session 限制及官方支援的處理方式。
- 如何隔離父子程序的環境變數與認證資訊。
- 如何避免載入 Plugin 後產生遞迴呼叫。
- 如何避免子程序意外使用官方 Claude API。
- 如何解析結構化輸出及工具執行事件。
- 如何保留 Session ID 及繼續既有任務。
- 如何有效取消程序及其衍生程序。
- 如何避免繼承非必要的 MCP、Plugins、Hooks 與遠端服務設定。

不得為了解決 Nested Session 問題而破壞 Claude Code 的安全機制或未經驗證地繞過限制。

如果 Claude Code Headless Mode 無法可靠支援本需求，請評估 OpenCode 或其他成熟的本地 Coding Agent 作為替代 Runtime。

Runtime 必須採用可替換的介面設計，避免與單一 CLI 耦合。優先使用成熟、可靠的現有工具，不要在第一階段自行開發完整 Coding Agent。

## 5. Plugin 指令

請提供以下指令，並遵循 Claude Code 官方 Plugin Namespace 規範。

| 指令 | 功能 |
|---|---|
| `/qwen:setup` | 初始化、設定 Gateway 及檢查環境 |
| `/qwen:doctor` | 診斷 Gateway、模型、Runtime 及工具相容性 |
| `/qwen:models` | 顯示可使用的模型 |
| `/qwen:model` | 設定預設模型 |
| `/qwen:task` | 委派一般開發任務 |
| `/qwen:implement` | 實作指定功能 |
| `/qwen:review` | 唯讀程式碼審查 |
| `/qwen:adversarial-review` | 對抗式程式碼及架構審查 |
| `/qwen:rescue` | 協助分析及修復複雜問題 |
| `/qwen:fix` | 修復指定 Bug |
| `/qwen:test` | 撰寫或執行測試 |
| `/qwen:status` | 查詢任務狀態 |
| `/qwen:result` | 取得任務執行結果 |
| `/qwen:cancel` | 取消指定任務 |
| `/qwen:resume` | 繼續先前任務 |
| `/qwen:jobs` | 列出目前及歷史任務 |
| `/qwen:config` | 查看及管理 Plugin 設定 |
| `/qwen:help` | 顯示使用說明 |

請支援適當的指令參數：

```text
--model
--background
--wait
--write
--read-only
--worktree
--timeout
--resume
--job-id
--json
```

實際指令參數解析方式必須符合 Claude Code Plugin 支援的機制。

預期使用範例：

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

## 6. 自動任務委派

除了手動指令，請提供 Claude Code Subagent 或其他官方支援的委派機制，讓主要 Claude Agent 可以依照任務性質主動使用 Qwen。

例如使用者對 Opus 說：

「你負責設計整個系統架構，Codex 負責核心商業邏輯，Qwen 負責管理後台、CRUD API 及單元測試。」

Opus 應能：

1. 分析需求。
2. 拆分任務。
3. 指定任務範圍及驗收條件。
4. 選擇是否使用獨立 Worktree。
5. 委派任務給 Qwen。
6. 查詢 Qwen 任務進度。
7. 取得修改結果。
8. 審查程式碼。
9. 要求 Qwen 修正問題。
10. 由主要 Agent 或使用者決定是否合併。

委派給 Qwen 的內容至少包含：

- Task ID
- Task Description
- Project Root
- Working Directory
- Allowed File Scope
- Project Coding Standards
- Architecture Constraints
- Acceptance Criteria
- Test Requirements
- Permission Mode
- Model ID

必須避免主要 Claude Agent 與 Qwen 在沒有協調的情況下同時修改相同檔案。

不得讓子 Agent 無限制地再次呼叫 Qwen Plugin，避免遞迴委派及資源耗盡。

## 7. Git Worktree

為了支援多個 AI Agent 同時開發，請實作選配的 Git Worktree 隔離機制。

需求：

- 支援自動建立獨立 Worktree。
- 支援指定現有 Worktree。
- 每個寫入任務可擁有獨立 Branch。
- 支援多任務平行執行。
- 每個任務保留 Git Diff。
- 顯示修改檔案及測試結果。
- 提供合併建議。
- 檢查 Branch、Worktree 與檔案衝突。
- 禁止未經授權自動合併至 main 或 master。
- 禁止未經授權自動 push、force push。
- 禁止刪除包含未提交修改的 Worktree。
- 不得擅自執行 git reset --hard 或 git clean -fd。

預期架構：

```text
project/
  main

project-worktrees/
  qwen-job-001/
  qwen-job-002/
  qwen-job-003/
```

預設以目前專案所在 Commit 作為 Worktree 基準，若主工作目錄存在未提交修改，應明確提示其是否包含於新任務，不得默默遺失使用者的工作。

## 8. 背景任務管理

請支援前景及背景任務。背景任務不得阻塞主要 Claude Code Session。

每個 Job 必須具有獨立識別碼與持久化狀態，至少包含：

```text
job_id
project_id
parent_session_id
agent_session_id
model
task
working_directory
worktree
branch
permission_mode
status
created_at
started_at
finished_at
exit_code
result
```

任務狀態：

```text
queued
running
completed
failed
cancelled
timed_out
interrupted
```

支援：

- 任務排隊
- 併發數限制
- 即時事件或日誌查詢
- 任務取消
- Timeout
- 程序異常終止偵測
- 重啟後狀態恢復
- 歷史結果查詢
- 安全清理暫存資源

背景任務若使用 detached process 或 daemon，必須妥善處理 PID 驗證、程序生命週期與孤兒程序，不得誤殺其他使用者程序。

初始版本預設最大併發數為 1，使用者可以自行調整。不可假設本地模型支援無限制併發。

## 9. 結構化執行結果

主要 Claude Agent 必須能理解 Qwen 的執行結果，而不是只收到無結構的終端機輸出。

建議結果格式：

```json
{
  "job_id": "job-123",
  "status": "completed",
  "model": "qwen4:35b-a3b",
  "summary": "Implemented user management API",
  "files_changed": [],
  "tests": {
    "executed": true,
    "passed": 12,
    "failed": 0
  },
  "git": {
    "branch": "qwen/job-123",
    "worktree": "",
    "commit": null
  },
  "warnings": [],
  "remaining_tasks": [],
  "review_required": true
}
```

這只是建議資料結構，實際欄位可以依照實作需要調整。

測試結果、修改檔案及 Git Diff 必須盡可能透過實際程序輸出取得，不得單純相信模型自行聲稱已完成。

## 10. 安全性與隱私

本專案非常重視安全性與資料隱私。

必須符合以下規範：

- 不收集 Telemetry。
- 不收集 Analytics。
- 不將使用者程式碼上傳至額外的第三方服務。
- 不提供隱藏的遠端控制功能。
- 不使用外部 SaaS 管理任務。
- 不依賴開發者自有的雲端伺服器。
- 不在 Log、錯誤訊息、Job Record 中記錄 API Key。
- 不將 API Key 寫入 Git Repository。
- 不將 API Key 放入 Slash Command 或模型 Prompt。
- macOS 優先支援 Keychain 儲存 API Key。
- Linux 支援安全的 Credential Provider 或環境變數。
- 設定檔與任務資料使用適當的檔案權限。
- Gateway 預設要求 HTTPS。
- 不允許關閉 TLS 憑證驗證。
- 不得自動 fallback 至任何官方或外部 AI 模型。
- Gateway 連線失敗時必須安全失敗。
- 不得繼承不必要的 Anthropic 官方認證資訊。
- 不得預設使用 `--dangerously-skip-permissions`。
- 不得未經授權執行 sudo 或破壞性指令。
- 不得執行模型輸出的任意字串作為 Shell 指令；工具執行必須透過結構化參數、權限檢查及核准機制。
- 外部程序啟動應使用參數陣列，避免 Shell Injection。
- 避免 Path Traversal、Symlink Escape 及工作目錄逃逸。
- 明確防範專案檔案、工具輸出與任務內容中的 Prompt Injection。

Review 類任務預設唯讀，唯讀限制必須透過實際工具權限或隔離機制強制執行，不能只透過 Prompt 要求模型不要修改檔案。若無法提供可靠的唯讀隔離，必須明確拒絕以唯讀模式執行，而不是宣稱已受到保護。

寫入任務必須受到使用者授權及明確的工作範圍限制。

需要注意：主要 Claude Agent 本身如果使用官方 Claude 模型，其收到的 Qwen 任務結果仍可能傳送至 Anthropic。因此應支援：

- 完整結果回傳模式
- 僅摘要回傳模式
- 本地結果保留模式

不得將整個系統宣稱為完全離線，除非主要 Agent、子 Agent 及所有工具均受到實際的網路隔離。

## 11. 設定與模型管理

請將設定拆分為 Global Configuration 與 Project Configuration。

例如：

```text
~/.config/qwen-plugin/
  config.json
  jobs/
  logs/
  sessions/
```

設定範例：

```json
{
  "gateway": {
    "baseUrl": "",
    "authType": "bearer",
    "credentialProvider": "keychain"
  },
  "models": {
    "default": "qwen4:35b-a3b",
    "available": ["qwen4:35b-a3b"],
    "autoDiscovery": true
  },
  "runtime": {
    "provider": "claude-code",
    "timeoutSeconds": 1800,
    "maxTurns": 50,
    "maxConcurrentJobs": 1
  },
  "security": {
    "allowCloudFallback": false,
    "defaultPermissionMode": "read-only",
    "telemetry": false
  },
  "worktree": {
    "enabled": true,
    "autoMerge": false
  },
  "results": {
    "returnMode": "summary"
  }
}
```

以上為參考格式，請建立正式的 Configuration Schema、驗證機制及設定版本遷移機制。

Plugin 設定不得修改使用者原本的 Claude Code Global Settings，除非使用者明確授權。不得破壞原本的 Codex Plugin 或其他 Claude Code Plugins。

## 12. 技術選型

優先考慮：

- Node.js / TypeScript 作為 Plugin Runtime。
- Claude Code 官方 Plugin Manifest。
- 官方 Skills 與 Subagents。
- Node.js Child Process API。
- 結構化 JSON / JSONL。
- 本地持久化任務資料。
- Git CLI。
- macOS Keychain。

主要原因是 Claude Code Plugin 與 Codex Plugin 的整合生態適合使用輕量的本地程序。

但請不要盲目採用上述技術。如果有更簡單、安全且成熟的實作方式，可以提出替代方案並說明原因。

第一階段不需要：

- Web Dashboard
- Electron
- Docker
- Kubernetes
- Redis
- 外部資料庫
- 外部 Web Server
- 雲端管理平台

優先確保核心 Plugin 功能可以正常使用。

## 13. 建議專案結構

```text
qwen-plugin-cc/
  .claude-plugin/
    plugin.json
    marketplace.json
  plugins/
    qwen/
      .claude-plugin/
        plugin.json
      skills/
      agents/
      scripts/
      hooks/
  src/
    cli/
    commands/
    runtime/
      providers/
        claude-code/
        opencode/
    gateway/
    models/
    jobs/
    sessions/
    worktree/
    permissions/
    credentials/
    config/
    security/
    utils/
  tests/
    unit/
    integration/
    fixtures/
  docs/
    ARCHITECTURE.md
    SECURITY.md
    CONFIGURATION.md
    DEVELOPMENT.md
    TROUBLESHOOTING.md
  README.md
  LICENSE
  CHANGELOG.md
  package.json
  tsconfig.json
  CLAUDE.md
  AGENTS.md
```

此結構為參考，請依照最新版 Claude Code Plugin Marketplace 與 Plugin Manifest 規範調整，不要建立不符合官方規格的目錄。

## 14. 開發階段

### Phase 1：核心 MVP

優先完成：

- Plugin 安裝及載入
- Gateway URL 設定
- API Key 安全儲存
- 模型選擇
- Gateway 連線測試
- SSE 及 Tool Calling 測試
- Agent Runtime 啟動
- `/qwen:setup`
- `/qwen:doctor`
- `/qwen:models`
- `/qwen:task`
- `/qwen:review`
- `/qwen:implement`
- 基本權限管理
- 結構化任務結果
- 基本測試
- 安裝及使用文件

Phase 1 的驗收目標是可以在正常使用官方 Opus 的 Claude Code Session 中，直接透過 Qwen Plugin 讓本地模型完成程式開發任務。

### Phase 2：背景任務及 Worktree

- 背景任務
- Job Queue
- Job Status
- Job Result
- Job Cancellation
- Session Resume
- Git Worktree
- 多任務隔離
- 併發管理
- 重啟恢復

### Phase 3：多 Agent 協作

- Claude 主動委派
- 多模型路由
- Codex 與 Qwen 協作
- 任務範圍管理
- 自動審查流程
- 任務依賴關係
- Worktree 衝突偵測
- 安全的結果回傳策略

不要在 Phase 1 尚未穩定之前加入過多進階功能。

## 15. 驗收測試

必須建立測試專案，並驗證以下情境：

1. 原本的 Claude Code 官方模型正常使用。
2. Qwen Plugin 安裝成功。
3. 使用者可以設定自訂 Gateway。
4. API Key 不會出現在 Log、Prompt 或 Git Repository。
5. Plugin 可以正確使用 `qwen4:35b-a3b`。
6. Qwen 可以讀取及理解專案。
7. Qwen 可以在授權後修改檔案。
8. Qwen 可以執行測試。
9. Qwen 可以取得測試結果並修正錯誤。
10. Review 模式無法修改專案檔案。
11. Gateway 斷線時不會 fallback 至官方 API。
12. Gateway API Key 錯誤時能正確處理。
13. SSE 中斷時能正確回報錯誤。
14. Qwen Tool Calling 可以進行多輪互動。
15. 任務取消後不會留下失控程序。
16. Plugin 不會造成遞迴呼叫。
17. 多個 Worktree 不會互相覆蓋檔案。
18. Qwen Plugin 不會影響既有 Codex Plugin。
19. 模型切換不會影響主要 Claude Agent。
20. Plugin 移除後不會破壞 Claude Code 原本的設定。

使用 Mock Gateway 建立可重複執行的測試，真實 Gateway 測試則採用使用者明確提供的環境設定。

請區分已經實測成功、Mock 測試成功及尚未驗證的功能，不得虛報完成。

## 16. 安裝及使用體驗

最終希望使用者可以透過類似以下方式安裝：

```text
/plugin marketplace add OWNER/qwen-plugin-cc
/plugin install qwen@qwen-marketplace
/reload-plugins
/qwen:setup
```

實際 Marketplace Name 與安裝指令需遵循官方規格，並以真實專案設定為準。

使用者設定完成後，平常只需要在原本的 Claude Code 中輸入：

```text
/qwen:task 幫我分析專案
/qwen:implement --write 幫我新增會員管理功能
/qwen:review 檢查這次程式碼修改
```

不需要重新啟動主要 Claude Code、不需要修改主要模型、不需要直接連接 Ollama。

## 17. 開發執行要求

請你擔任本專案的資深軟體架構師及主要開發者。

執行順序：

1. 研究最新版官方文件。
2. 研究 OpenAI Codex Plugin 的架構及授權。
3. 檢查目前專案目錄與環境。
4. 確認 Claude Code 版本及 Plugin API。
5. 評估 Headless Runtime 可行性。
6. 建立技術架構與安全設計。
7. 建立實作計畫與驗收標準。
8. 開始實作 Phase 1。
9. 撰寫並執行測試。
10. 修正實際發現的問題。
11. 提供可安裝及使用的 Plugin。
12. 完成後整理後續 Phase 2、Phase 3 計畫。

請先建立以下文件作為專案的共同規範：

- `PLAN.md`
- `CLAUDE.md`
- `AGENTS.md`
- `docs/ARCHITECTURE.md`
- `docs/SECURITY.md`

之後的實作必須遵循這些文件，若架構有所調整，必須同步更新文件。若這些檔案已存在，先閱讀並保留原有規範，僅做必要的合併，不得直接覆蓋使用者的工作。

不要只產出概念、範例程式碼或開發計畫。完成規劃後，請直接開始建立實際專案及可運作的 MVP。

如果遇到技術限制，請先根據官方文件及實際測試尋找合適方案，不要編造不存在的 CLI 參數、Plugin API 或功能。

**優先順序：安全性 > 正確性 > 穩定性 > 核心功能完整性 > 擴充性 > 開發速度。**
