# qwen-plugin-cc

在 Claude Code 中把開發任務委派給**你自己 AI Gateway 上的 Qwen 模型**——不用離開 Claude Code、不用切換主要模型、不用直接連 Ollama。

主 Session 繼續使用 Opus / Sonnet；當你輸入 `/qwen 想做的事`（或主 Agent 自行決定委派）時，Plugin 會啟動一個**獨立、隔離的 Coding Agent**（Claude Code headless runtime），它的所有模型請求只送往你設定的 Gateway。Qwen 可以讀取與搜尋程式碼、修改檔案、執行測試、使用 git worktree，並把**可驗證的結構化結果**交回主 Agent。

> 設計靈感來自 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc)（Apache-2.0），但未複製其程式碼。

> 版本 0.5.1。核心流程已於 2026-12-15 以真實 Gateway + `qwen4:35b-a3b`（macOS、Claude Code 2.1.347） 實測；Linux 與大型任務尚未驗證。詳見下方「驗證狀態」。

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

**最簡單的用法：`/qwen` 加上想做的事。** Claude 會判斷要用哪個功能，不必記下面的指令：

```text
/qwen 幫我下載 https://example.com/ 這一頁的圖片、背景，放到 assets
/qwen 登入失敗時沒有顯示錯誤，幫我修好
/qwen 檢查我剛剛改的程式碼
/qwen 這個專案在做什麼？
/qwen 下載 https://example.com/album 的照片，需要登入
/qwen 目前進度如何
```

您的話明確要求修改時才會給寫入權限，意思不清楚時會用唯讀或先問您。設定與清理請用 `/qwen:setup`、`/qwen:config`、`/qwen:jobs`。想完全自己控制時，再使用下列指令：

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
| `/qwen:research [--login <網址>] <問題與網址>` | 讀網頁、整理重點或回答問題，不存檔 |
| `/qwen:download [--out <資料夾>] [--login <網址>] <描述與網址>` | 依描述挑選並下載圖片、CSS 背景、素材或檔案。兩者都看不到您的專案，也沒有搜尋功能，需提供網址 |
| `/qwen:review [--base <ref>] [重點]` | 唯讀程式碼審查（未提交修改，或分支差異） |
| `/qwen:adversarial-review [--base <ref>] [重點]` | 唯讀對抗式程式碼與架構審查 |
| `/qwen:status [job-id] [--all] [--wait]` | 查詢任務狀態與最近事件 |
| `/qwen:result [job-id] [--full] [--json]` | 取得任務結果 |
| `/qwen:cancel [job-id]` | 取消任務（終止整個程序樹） |
| `/qwen:resume [--job-id <id>] <後續指示>` | 延續先前任務的 Agent session，也用來回覆 Qwen 問您的問題 |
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
| `--effort auto\|low\|medium\|high\|xhigh\|max` | 思考深度。預設 `auto`：審查用 `high`，其他任務用 `low`。`/qwen:resume` 沿用上次指定的值，可重新指定 |
| `--scope <glob>` | 允許修改的檔案範圍（可重複；由權限規則與 sandbox 強制，超出範圍的新檔案會使 Job 失敗） |
| `--allow-domain <主機名稱>` | 讓這一個寫入任務連到指定網站（可重複，最多 5 個）。Plugin 會先跳出視窗請您同意 |
| `--out <資料夾>` | 只用於 `download`：下載位置 |
| `--login <網址>` | 用於 `research`、`download`：先由您在獨立的 Chrome 視窗登入該網站（macOS） |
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
/qwen:download --out assets/images 下載這頁所有產品照片，不要 logo 和廣告 https://example.com/products
/qwen:download --out assets 下載 https://example.com/ 這一頁的圖片、背景
/qwen:implement --write --allow-domain registry.npmjs.org 安裝 dayjs 並加上日期格式化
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

**執行進度**：Qwen 工作時，輸入框上方會出現動態列，例如 `Qwen fix · editing math.js  1m23s`，最多列出 3 個任務，結束後自動消失。只顯示步驟種類與檔名；`local` 回傳模式連檔名也不顯示。需要支援 hooks module 的 Claude Code（已在 2.1.351 的終端機驗證；更舊的版本未驗證）。

## 自動委派

除了手動指令，Plugin 提供 subagent **`qwen:qwen-agent`** 與內部 skill `qwen-delegation`，讓主 Claude Agent 能自行決定把工作交給 Qwen。例如你對 Opus 說：

> 你負責設計整個系統架構，Codex 負責核心商業邏輯，Qwen 負責管理後台、CRUD API 及單元測試。

主 Agent 可以拆分任務，透過 `qwen:qwen-agent` 送出包含任務描述、允許的檔案範圍、程式風格、架構限制、驗收條件、測試要求、權限模式、是否使用 worktree 的委派內容；之後查詢進度、取得結果、審查 diff，並以 `/qwen:resume` 要求修正。**合併永遠由你或主 Agent 在你的同意下手動進行**——Plugin 從不 merge、不 push。

主 Agent 也可以依任務選擇思考深度與模型：困難的唯讀分析可調高到 `medium` 或 `high`，寫入任務維持預設，`xhigh` 與 `max` 只在你要求時使用；模型只從 Gateway 的清單中挑選。你有指定時一律以你的為準。這些是給主 Agent 的指引，不是強制限制。

`qwen:qwen-agent` 只有 Bash 工具，只負責把委派內容轉交給 Plugin，本身不修改程式碼。為避免衝突：同一工作目錄同時只能有一個 in-place 寫入 Job；平行寫入請使用 worktree；主 Agent 要編輯正被 Qwen 修改的目錄時，hook 會先詢問你。子 Agent 無法再次呼叫 Qwen（遞迴防護）。

## 結果

結果中的**事實**來自實際程序：修改的檔案與 diff 來自 git（非 git 目錄則比對執行前後的檔案，沒有 diff）、測試結果來自 Agent 實際執行的指令輸出、被拒絕的工具呼叫來自 Runtime。模型自己的描述另外放在 `agent_report`，標示為未驗證。寫入 worktree 的 Job 會在自己的 branch 上 commit，並附上衝突分析與合併建議。

## 安全與權限

核心原則：**看得到專案的任務預設不能上網，能自由上網的任務看不到專案。** 這樣即使網頁或檔案裡藏有給 AI 看的惡意指令，也難以把程式碼傳出去。這些限制由工具權限與 sandbox 強制，不是只靠提示詞要求模型遵守。

| 模式 | 適用指令 | 讀專案 | 改專案檔案 | 執行指令 | 上網 |
|---|---|---|---|---|---|
| 唯讀（預設） | `task`、`rescue`、`review`、`adversarial-review` 等 | ✅ | ❌ | ❌ | ❌ |
| 寫入（加 `--write`） | `implement`、`fix`、`test`、`task`、`rescue` | ✅ | ✅ 限工作目錄，可用 `--scope` 縮小 | 只有允許清單內的指令，在 sandbox 中執行 | ❌ 除非您同意 `--allow-domain` |
| 網頁 | `research`、`download` | ❌ | ❌ `download` 只能把檔案存到指定資料夾 | ❌ | ✅ 只限公開網站 |

**任何模式都不會做的事**：push、merge、強制還原、修改 `.git`、`.claude` 或 CI 設定、改用官方或其他模型、略過權限檢查。API Key 只存在系統的 Keychain 或環境變數，不會出現在對話、提示詞、紀錄或指令列。

**下載的檔案**：只存檔，不開啟、不解壓、不執行，也不覆蓋既有檔案。單檔上限 100 MB，每次執行最多 2000 個、共 1 GB。未指定 `--out` 時放在 `~/Downloads/qwen-research/<job-id>/`。來源網址記在同資料夾的 `sources.csv`，公開使用前請自行確認授權。

**需要登入的網頁**：對 `/qwen` 說明「需要登入」並附上網址，或使用 `--login <網址>`。Plugin 會開啟一個獨立的 Chrome 視窗，由您自己登入，按「Continue」後 Qwen 才開始。

- Qwen 只能開啟您給的網址，以及在該網站頁面上找到的連結；不能點擊、填表或送出，看起來像登出或刪除的連結也不會開啟。
- 登入狀態只用於該網站。頁面上連到**其他網站**的檔案會以不帶登入的方式下載；如果那裡也需要登入，會跳出視窗讓您選擇要允許哪些網站、這個 session 全部允許，或全部拒絕。5 分鐘沒有回應視為拒絕。
- Qwen 看不到密碼與 cookie，也碰不到您平常使用的 Chrome。
- 同一個 session、同一個網站只需登入一次。session 結束時刪除登入資料；直接關閉視窗，或說「`/qwen 清除網頁登入`」，也會立即刪除。萬一沒有正常結束，最長保留 12 小時。
- 讀到的內容會整理成回答，**送回主 Claude 的對話**。敏感內容請加 `--return-mode local`。
- 不會繞過防機器人驗證；部分登入服務可能拒絕這種視窗。請確認網站條款允許下載。

**Qwen 卡住時**：它會停下來提問，狀態顯示 `needs_help`，已完成的部分會保留。

- 技術問題由 Claude 回答，Qwen 接著做，您會看到一行說明。
- 需要權限，或需要您選擇時，Claude 會問您。Claude 的回答不能增加 Qwen 的權限，這由程式強制。
- 連續回答 2 次仍卡住時，會停下來向您報告。
- 任務紀錄可能包含 Claude 的回答。**請勿用這些紀錄訓練或微調模型**，並請以自己的帳號使用；詳見 [Anthropic 條款](https://www.anthropic.com/legal/consumer-terms)。
- 問題與回答會出現在主 Claude 的對話中。`--return-mode local` 的任務不會顯示問題內容，只通知您查看本機檔案。

**單一任務的網域許可**：寫入任務預設不能連網。加上 `--allow-domain registry.npmjs.org` 時，Plugin 會跳出 macOS 視窗，列出網站、資料夾與風險；按下同意才會開始，而且只對這個任務有效，續接時要重新詢問。未回應視為不同意，模型或 Claude Code 的自動模式都無法代替您回答。允許 `registry.npmjs.org` 時也會開放 `npm install --ignore-scripts`（不執行套件的安裝程式）。若任務因為連不上某個網站而受阻，結果會列出網站名稱。Linux 或沒有桌面的環境無法顯示視窗，會拒絕執行。請注意：同意後，Qwen 執行的程式有可能把專案內容傳到該網站。

**可以放寬的設定**（只能由您在全域設定開啟，專案內的設定檔無法放寬）：

| 設定 | 預設 | 放寬後的風險 |
|---|---|---|
| `runtime.allowLocalServer` | `false` | Qwen 執行的程式可連到您電腦上所有本機服務，例如資料庫 |
| `security.allowedNetworkDomains` | 空 | 寫入任務可連到列出的網域，程式碼有可能被傳到那裡 |
| `security.allowedBashCommands` | 常見的測試與建置指令 | 加入的指令可被 Qwen 執行 |
| `runtime.sandbox` | `true` | 關閉後，指令不再受檔案與網路隔離。不建議 |

**仍需留意**：
- Qwen 的回答可能有錯，請以結果中的「修改的檔案」「測試」「下載的檔案」為準，並審查內容。
- 被 git 忽略的機密檔（`.env`、`*.pem`、`*.key` 等）無法被修改，但仍可能被 Qwen 讀到。其他被忽略的檔案可能被改到，而且不會列在修改清單中。
- 使用 `/qwen:research`、`/qwen:download` 時，對方網站會看到您的 IP，請勿在描述中寫入機密。
- 沙箱只在 macOS 實測過，Linux 尚未驗證。

完整的威脅模型與限制見 `docs/SECURITY.md`。

## 隱私

- Plugin 不收集 telemetry、不使用雲端或 SaaS，也不連線到 Gateway 以外的服務。例外是您執行 `/qwen:research`、`/qwen:download` 時讀取的網頁，以及您同意的 `--allow-domain`。
- Qwen Agent 的所有模型請求只送往你的 Gateway；子程序不繼承你的 Anthropic 登入，失敗時不會 fallback 到任何官方模型。
- **但是**：交回主 Claude Agent 的結果是對話的一部分，若主 Agent 使用 Anthropic 官方模型，這些內容**可能會被送到 Anthropic**。`qwen:qwen-agent` subagent 本身也在 Claude 模型上執行，因此委派內容同樣會經過 Anthropic。若程式碼不得離開本機：
  - `--return-mode local`：只回傳狀態與數量，完整結果留在本機 `~/.config/qwen-plugin/jobs/<job-id>/result.json`。
  - `--return-mode summary`（預設）：只回傳摘要與事實，不含 diff 與完整輸出。
  - 也可在專案的 `.qwen-plugin.json` 設定 `results.returnMode`，但只能比全域設定更嚴格。
- **本系統不是完全離線的**。除非主 Agent、子 Agent 與所有工具都受到實際的網路隔離，否則不應如此宣稱。


## 驗證狀態

| 類別 | 項目 |
|---|---|
| **實測**（真實 Gateway + `qwen4:35b-a3b`，macOS） | `/qwen:setup`、`/qwen:doctor` 全部探測、修 bug 並跑測試、`--scope` 寫入、唯讀 review、兩個 worktree 同時修改同一檔案、resume、取消（無殘留程序）、`local` 回傳模式、與 Codex Plugin 同時載入、`/qwen:research` 歸納網頁並下載圖片、下載整頁圖片與 CSS 背景、`/qwen` 自然語言分派（修 bug、審查、提問、讀網頁、查進度）、透過 `qwen:qwen-agent` 委派（各一次）。皆為小型測試專案 |
| **Mock 測試**（真實 Claude Code 2.1.347 + 本機 Mock Gateway） | Runtime 隔離、檔案範圍與受保護路徑（含測試程式碼的越界寫入）、sandbox 網路封鎖、`--allow-domain` 在 sandbox 中安裝 npm 套件、Agent 的 Bash 看不到 Token、錯誤 Key / Gateway 斷線 / SSE 中斷（無 fallback）、max turns、任務逾時、併發佇列、同一目錄不允許兩個寫入任務、slash command 參數展開、Plugin 安裝與移除（隔離的設定目錄） |
| **未驗證** | 在真實的會員網站登入後下載（目前以本機測試網站驗證）、在許可視窗按下「允許」後的完整流程、Linux（secret-tool、sandbox）、大型專案與長時間任務、實際重開機後的恢復、`--worktree-path` 的端到端流程、拆分給多個 Agent 的大型協作 |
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
