# CLAUDE.md — qwen-plugin-cc 專案規範

本檔案是 Claude Code 在此 repo 工作時必須遵守的規範。其他 Coding Agent 請見 `AGENTS.md`（內容相同、較精簡）。
需求來源：`qwen.md`。計畫與狀態：`PLAN.md`。架構：`docs/ARCHITECTURE.md`。安全：`docs/SECURITY.md`。

**優先順序：安全性 > 正確性 > 穩定性 > 核心功能完整性 > 擴充性 > 開發速度。**

## 語言

- 給使用者看的文字（對話、文件 prose）用繁體中文。
- 程式碼、識別字、註解、commit 訊息、CLI 輸出用英文。

## 技術規範

- **零 runtime dependencies**。不得新增 `dependencies`；只能使用 Node.js 內建模組（`node:fs`、`node:child_process`…）。dev 工具也盡量不用。
- Node.js **>= 20.3**，ESM，副檔名 `.mjs`，每個檔案第一行 `// @ts-check`，型別以 JSDoc 表達。不使用 TypeScript 編譯步驟。
- 不得使用 Node 20.3 沒有的 API（例如 `fetch`、`AbortSignal.timeout`、`AbortSignal.any`、`structuredClone` 可用；較新的 API 須有 fallback）。

## 目錄結構

只有 `plugins/qwen/` 會被安裝到使用者電腦。**所有 Plugin 執行期程式碼必須位於 `plugins/qwen/` 內**，不可引用 repo 根目錄的檔案。

```text
.claude-plugin/marketplace.json     marketplace（name: qwen-plugin-cc）
plugins/qwen/
  .claude-plugin/plugin.json        plugin manifest（name: qwen）
  skills/<command>/SKILL.md         slash commands → /qwen:<command>
  skills/qwen-delegation/SKILL.md   內部 skill（user-invocable: false）
  agents/qwen-agent.md              subagent qwen:qwen-agent（只有 Bash 工具）
  hooks/hooks.json                  PreToolUse edit guard、SessionEnd 清除網頁登入、載入 progress.mjs
  hooks/progress.mjs                動態進度列（Claude Code hook 環境，無 Node API）
  types/index.d.ts                  進度列的 state 型別（只供 validate 與編輯器）
  scripts/                          只放進入點（qwen-companion.mjs、edit-guard-hook.mjs、session-end-hook.mjs、progress.mjs）
  src/<domain>/*.mjs                模組：cli, commands, config, credentials, gateway, git,
                                    jobs, permissions, prompts, results, runtime, security,
                                    utils, worktree
tests/unit/  tests/integration/  tests/fixtures/mock-gateway.mjs
docs/                               ARCHITECTURE / SECURITY / CONFIGURATION / DEVELOPMENT / TROUBLESHOOTING
```

- `scripts/` 只放薄薄的進入點；邏輯一律放 `src/<domain>/`。
- 不要建立不符合 Claude Code 官方 Plugin 規格的目錄。

## 安全不變式（不可違反）

1. 不收集 telemetry / analytics；不連線到 Gateway 以外的任何服務（唯一例外：使用者明確執行的 `research`、`download` 任務可讀取網頁，且該任務不得接觸專案檔案、不得執行指令、不得連到本機或內部網路；以及使用者在原生視窗同意的 `--allow-domain`，只對單一 Job 有效）；不依賴任何雲端或 SaaS。
2. API Key 不得出現在：log、錯誤訊息、job record、事件檔、命令列參數（argv）、slash command 參數、模型 Prompt、Git repository。所有可能輸出的字串都要經過 `redact()`。
3. API Key 只經由 Keychain / secret-tool / `QWEN_GATEWAY_API_KEY` 取得；輸入只能透過原生隱藏對話框或隱藏 TTY，**絕不透過對話**。
4. Gateway 預設強制 HTTPS；只有 loopback 且 `gateway.allowHttpLoopback=true` 時允許 http。拒絕 `NODE_TLS_REJECT_UNAUTHORIZED=0`。不跟隨 redirect。
5. 不得 fallback 至任何官方或其他模型端點。`security.allowCloudFallback`、`security.telemetry`、`worktree.autoMerge` 只能是 `false`。
6. Runtime 子程序環境變數一律由 allow-list 建立，不繼承父程序的 `ANTHROPIC_*`、`CLAUDE_CODE_*`、OAuth、雲端供應商設定；使用 Plugin 專屬的 `CLAUDE_CONFIG_DIR`。
7. 不得使用 `--dangerously-skip-permissions` 或 `bypassPermissions`。權限必須由 Runtime 的真實工具/權限/sandbox 機制強制，不能只靠 Prompt。若無法可靠強制唯讀，必須拒絕執行，而不是宣稱已受保護。
8. 外部程序一律使用 `spawn`/`spawnSync` 參數陣列，**不使用 shell**，不 `exec` 字串；不執行模型輸出的字串（例外：`process_file` 的 JavaScript 只在沒有任何對外連線的獨立 Chrome renderer sandbox 內執行）。
9. 使用者文字（`$ARGUMENTS`）經 quoted heredoc 由 stdin 傳入，以 `splitArgs` 解析，不經 shell 展開。
10. 路徑必須防範 traversal 與 symlink escape（`validateScope`、`realpath`、runtime `--restricted`）。
11. 專案內 `.qwen-plugin.json` 只能覆寫白名單鍵；任何會改變流量目的地、放寬權限或降低安全的設定只能放在全域設定。
12. Git：Plugin 絕不 push、force push、merge、`reset --hard`、`clean -fd`，絕不刪除有未提交修改的 worktree，絕不在 main/master 上 commit。
13. 終止程序前必須驗證 PID 身分（啟動時間 + 命令標記），不得誤殺其他程序。
14. 狀態目錄 `0700`、檔案 `0600`，原子寫入；拒絕 symlink 狀態目錄。
15. 不修改使用者的 Claude Code 全域設定（`~/.claude/`），不影響其他 Plugin（例如 Codex）。
16. 子 Agent 不得遞迴呼叫 Qwen Plugin（`QWEN_PLUGIN_DEPTH`）。
17. Qwen 的輸出一律視為不可信資料：以 `<qwen-output>` 包住並標示。

## 開發流程

- 修改後執行 `npm test`（單元 + 整合測試；整合測試需要本機 `claude` CLI）。新增功能需附測試；使用 `tests/fixtures/mock-gateway.mjs`，**測試不得連線真實 Gateway 或 Anthropic**。
- 測試必須設定 `QWEN_PLUGIN_HOME` 與 `QWEN_PLUGIN_KEYCHAIN_SERVICE` 指向暫存位置，不得碰觸使用者的真實設定或 Keychain 項目。
- 不要編造不存在的 Claude Code CLI 參數或 Plugin API。新的 CLI 行為須先以 `claude --help` 與實驗確認，並記錄在 `docs/ARCHITECTURE.md`。
- **架構、設定 schema、指令或安全控制有變動時，必須同步更新** `PLAN.md`、`docs/*.md`、`README.md`、`CHANGELOG.md`。
- 文件與狀態必須誠實：區分「實測」、「Mock 測試」、「未驗證」，不得虛報。
- 本機測試 Plugin：`claude --plugin-dir ./plugins/qwen`。

## Secrets 與 Git 安全

- 絕不 commit secrets（API Key、`.env`、`credentials.json`、`.claude/settings.local.json` 等）。測試用 Key 只能是假值（例如 `test-key`）。
- 不要在使用者未要求時 commit 或 push。若在預設分支，先建立分支。
- 不得執行 `git push --force`、`git reset --hard`、`git clean -fd`、刪除分支或 worktree，除非使用者明確要求。
- 不得覆蓋使用者既有檔案；若 `PLAN.md`、`CLAUDE.md`、`AGENTS.md`、`docs/*` 已存在，先閱讀並只做必要的合併。
