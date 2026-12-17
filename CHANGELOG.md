# Changelog

格式參考 [Keep a Changelog](https://keepachangelog.com/)，版本遵循 [Semantic Versioning](https://semver.org/)。

## [Unreleased]

### 新增

- Qwen 任務執行時，輸入框上方顯示動態進度：目前步驟（例如 `editing math.js`）與經過時間，背景任務也適用。不顯示模型內容或指令。需要支援 hooks module 的 Claude Code（已在 2.1.351 驗證）。

### 變更

- 主 Agent 委派任務時可自行選擇思考深度（困難的唯讀任務）與模型（限 Gateway 清單內）；使用者指定的值優先。先前只有使用者要求時才會帶入。

### 修正

- `/qwen:resume` 會沿用前一個任務以 `--effort` 指定的思考深度；先前會回到預設值。未指定時仍依設定與任務類型決定。
- `/qwen:help` 補上 `--effort` 的 `xhigh` 與 `max`；各任務指令的參數提示補上 `--effort`。

## [0.5.1] - 2026-12-15

**安全更新，建議 0.4.0 與 0.5.0 的使用者盡快升級。**

### 安全性

- Chrome 的所有連線改經由 Plugin 內建的本機代理，只能連到公開位址。先前網頁的內嵌頁面、圖片、腳本、Worker 與重新導向可能連到本機或內部網路。
- `process_file` 改在獨立且完全離線的 Chrome 執行。先前腳本可透過 Web Worker 連網。
- 使用 `--login` 時，登入狀態只用於該網站。其他網站的檔案改為不帶登入下載；需要登入時，由使用者在原生視窗選擇是否允許。先前會自動帶上該視窗中的登入狀態。
- 「Log out」「Sign out」等含空格的連結現在會被擋下，重新導向到登出或刪除的連結也是。

### 修正

- 檔名以 `@`、`+`、`=` 開頭的檔案無法送到指定資料夾，並中斷同一批。
- 兩個任務同時要求登入同一網站時，後者會關閉前者的視窗；現在共用同一個視窗。
- 「下載全部圖片」漏掉由 JavaScript 產生的圖片；平行下載可能超過總量上限。
- 以 Chrome 讀取頁面的速度因背景分頁限制而過慢。

### 限制

- 需經由代理伺服器上網的電腦，使用 Chrome 的功能可能無法連線。

## [0.5.0] - 2026-12-15

### 新增

- Qwen 卡住時會停下來提問（狀態 `needs_help`）。技術問題由主 Claude 回答，Qwen 從原進度繼續；權限一律由使用者決定。連續最多自動回答 2 次，由程式強制。
- 網頁任務連續多次失敗且沒有進展時，工具先提醒，再停用，讓 Qwen 停止猜測並提問。

### 變更

- 網頁任務拒絕開啟 `.env`、`.git`、`.ssh` 等伺服器私有路徑。
- 以 `resume` 延續的任務沿用原本的回傳模式；`local` 任務延續後仍只留在本機。

## [0.4.0] - 2026-12-15

### 新增

- `/qwen:download`：下載功能從 `/qwen:research` 拆出。
- `--login <網址>`：由使用者在獨立的 Chrome 視窗登入後，讀取或下載該網站的內容（macOS）。登入在 session 結束時刪除；`logout` 可立即刪除。
- 以 JavaScript 產生內容的頁面會自動改用 Chrome 讀取。
- 大量下載：Qwen 以一小段程式從 JSON 等檔案產生清單（`process_file`），由 Plugin 分批、平行下載（`list_file`），網址不經過模型；中斷後以 `resume` 續傳。內建 Cocos Creator 素材 ID 還原。需要 Chrome。
- `status` 顯示距上次活動多久與對話長度。

### 變更

- `runtime.autocompactTokens` 為 `0` 時改為使用 160000，不再交由 Claude Code 判斷；它會高估未知模型的上限，導致從不壓縮。
- 每個任務的下載上限由 200 個提高為 2000 個檔案（總量仍為 1 GB）。
- 模型連續三次因 token 上限中斷且幾乎沒有輸出時，任務立即失敗並說明原因，不再空等。
- `/qwen:research` 只讀取與整理，不再有存檔工具；`--out` 只適用於 `/qwen:download`。

## [0.3.0] - 2026-12-15

### 新增

- `/qwen <想做的事>`：用一般說法交代任務，由主 Agent 選擇對應功能。只有明確要求修改時才給寫入權限。
- 委派 envelope 支援純文字格式（`key: value` 欄位、空行、任務內容）。

### 修正

- `qwen:qwen-agent` 與委派 skill 使用的 JSON heredoc 會被 Claude Code 的安全檢查攔下，改用純文字格式。
- 只讀網頁的 `research` 任務不再顯示「NO FILES CHANGED」；「none（說明）」不再被當成檔案或測試。

## [0.2.0] - 2026-12-15

### 新增

- `/qwen:research`：讀取公開網頁、歸納、依描述下載圖片與檔案，包含 CSS 背景圖；可一次下載整頁圖片。附來源清單 `sources.csv`。與專案隔離，見 `docs/SECURITY.md` 3.1。
- `--allow-domain`：讓單一寫入任務連到指定網站，由原生視窗徵求同意。結果會列出被擋下的網站（`blocked_domains`）。
- README 新增「安全與權限」。

### 修正

- 超過 64 KB 的輸出在 pipe 中被截斷。
- `/qwen:resume --job-id` 可以續接仍在執行的任務。
- 寫入任務可以修改被 git 忽略的機密檔（如 `.env`）而不被發現；現在拒絕寫入。
- 續接寫入任務時會沿用寫入權限但沒有說明；現在會顯示提示，可用 `--read-only` 取消。
- 各指令要求主 Agent 把結果貼進回覆，因為終端機會收合 Bash 輸出。
- 任務完成後計時器未清除，背景 worker 可能多停留 2 分鐘。

## [0.1.0] - 2026-12-15

首個版本。核心流程已於 2026-12-15 以真實 Gateway + `qwen4:35b-a3b`（macOS、Claude Code 2.1.347） 實測；未驗證項目見 `README.md`。

### 新增

- Marketplace `qwen-plugin-cc` 與 Plugin `qwen`（`plugins/qwen/`），零 runtime dependencies，Node.js >= 20.3。
- 指令：`/qwen:setup`、`doctor`、`models`、`model`、`config`、`task`、`implement`、`fix`、`test`、`rescue`、`review`、`adversarial-review`、`status`、`result`、`cancel`、`resume`、`jobs`、`help`。使用者參數經 quoted heredoc 由 stdin 傳入，不經 shell 評估。
- Claude Code headless runtime provider：allow-list 環境變數、隔離的 `CLAUDE_CONFIG_DIR`、`--restricted`、`--setting-sources ""`、`--strict-mcp-config`、`--disable-slash-commands`、`--permission-prompts none`、`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`、sandbox、init 事件的模型與工具檢查。
- 權限 profile：read-only（只有 Read/Glob/Grep）與 write（Bash allow/deny 清單、`--scope` 路徑規則、受保護路徑）。
- Gateway 設定：強制 HTTPS（loopback http 需明確開啟）、拒絕停用 TLS 驗證、不跟隨 redirect；Bearer 或 `x-api-key` 認證。
- API Key 儲存：macOS Keychain、Linux libsecret（`secret-tool`）、`QWEN_GATEWAY_API_KEY`；以原生隱藏對話框或隱藏 TTY 輸入。
- Gateway 相容性探測：authentication、non-streaming、SSE、tool calling、tool result 多輪、request cancellation、error handling、context；Runtime 端到端與唯讀強制測試。
- 模型自動探索（`GET /v1/models`）與手動模型清單；支援含冒號的模型 ID。
- 設定 schema（schemaVersion 1）、驗證、遷移；專案 `.qwen-plugin.json` 白名單覆寫。
- 背景 Job：detached worker、FIFO 佇列、併發上限（預設 1）、timeout、max turns、PID 身分驗證的取消、`interrupted` 狀態恢復、session resume、歷史保留 200 筆。
- Git worktree：每個 Job 獨立 branch、未提交修改需明確 include/exclude、job branch 自動 commit、`git merge-tree` 衝突分析與合併建議；從不 merge / push。
- 結構化結果：檔案變更與 diff 來自 git、測試結果來自實際指令輸出，模型自述另存於 `agent_report`；回傳模式 `full` / `summary` / `local`。
- 秘密遮罩（`redact`）套用於所有輸出、Job 紀錄與事件。
- 主動委派：subagent `qwen:qwen-agent`（只有 Bash）與內部 skill `qwen-delegation`；遞迴防護 `QWEN_PLUGIN_DEPTH`。
- PreToolUse hook：主 Agent 編輯正被 in-place Qwen 寫入 Job 使用的目錄時先詢問（fail-open）。
- 文件：`PLAN.md`、`CLAUDE.md`、`AGENTS.md`、`docs/ARCHITECTURE.md`、`SECURITY.md`、`CONFIGURATION.md`、`DEVELOPMENT.md`、`TROUBLESHOOTING.md`。
- 測試：單元測試與以 Mock Gateway + 真實 `claude` CLI 執行的整合測試。

### 安全修正（發佈前獨立審查）

- Slash command 的 heredoc 分隔符改為含 session ID，使用者貼上的文字無法提前結束 heredoc 而被當成 shell 指令。
- `--scope` 與受保護路徑同時套用到 Bash sandbox；超出範圍的變更會使 Job 失敗且不自動 commit。
- Plugin 的 git 子程序不再繼承 Gateway Key。
- `local` 模式不再經由進度、狀態或錯誤訊息洩漏內容；專案設定不能放寬回傳模式。
- 既有 worktree 必須乾淨且不自動 commit；清理不會刪除 git-ignored 檔案。
- Worker 異常死亡後先停止殘留的 Agent 再釋放 Job；寫入衝突檢查與建立 Job 為原子操作；每次送訊號前重新驗證程序身分。
- git 檢查失敗、Runtime 非零退出、`--help` 或經 pipe 的測試指令，不再被回報為成功。

### 實際使用回報的修正

- 沒有任何可見輸出的任務不再標為 `completed`。
- 寫入任務完成但沒有改檔、或實作／修復任務忘了加 `--write` 時，結果標題直接標示，並提供 `change_state` 欄位。
- 回合數改以模型回應計算，不再提早終止；預設上限 150。
- 非 git 目錄會列出變更的檔案，並納入範圍檢查。
- 被取消、逾時或終止的任務會保留回合數與權限拒絕紀錄；被中斷的測試不再算失敗。
- 新增逐字串流進度、`stop_reason` 與 token 紀錄（不含思考內容），並可偵測 Gateway 中斷。
- 測試後又修改檔案時會警告測試結果可能過期；移到背景執行的測試不再當成通過。
- 新增 `--effort` / `runtime.effort`；寫入任務會告知 Agent 可用的指令，並要求直接寫檔。

- 新增 `runtime.allowLocalServer`（預設關閉），讓寫入任務能啟動並檢查本機網站。
- 任務結束時會停止 Agent 留下的背景程序。

### 已知限制

- `opencode` runtime provider 尚未實作（fail closed）。
- 委派 envelope 的 `task_id`、`project_root`、`working_directory` 欄位被忽略（由 Plugin 決定）。
- 寫入衝突檢查只比對完全相同的工作目錄。
- `runtime.autocompactTokens` 小於 100000 的非零值會被忽略。
