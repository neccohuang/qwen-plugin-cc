# AGENTS.md — 給所有 Coding Agent（Codex / Qwen / 其他）

完整規範見 `CLAUDE.md`；本檔為精簡版，兩者衝突時以較嚴格者為準。
需求：`qwen.md`。計畫：`PLAN.md`。架構：`docs/ARCHITECTURE.md`。安全：`docs/SECURITY.md`。

優先順序：**安全性 > 正確性 > 穩定性 > 功能完整性 > 擴充性 > 開發速度**。

## 必須遵守

- 零 runtime dependencies；只用 Node.js 內建模組。Node >= 20.3，ESM `.mjs`，每檔 `// @ts-check` + JSDoc。
- Plugin 程式碼只能放在 `plugins/qwen/`（只有這個目錄會被安裝）。`scripts/` 只放進入點，邏輯放 `src/<domain>/`。
- 外部程序用參數陣列（`spawn`/`spawnSync`），不用 shell，不執行模型輸出的字串（例外：`process_file` 的 JavaScript 只在離線的 Chrome renderer sandbox 內執行）。
- API Key 不得出現在 log、錯誤訊息、job record、argv、Prompt、repo；輸出前一律 `redact()`。
- Gateway 只允許 HTTPS（loopback http 需明確開啟）；不得停用 TLS 驗證；不得 fallback 到其他模型端點；不得加入 telemetry。
- Runtime 子程序環境變數用 allow-list 建立；不得使用 `--dangerously-skip-permissions` / `bypassPermissions`；權限靠真實工具/權限/sandbox 強制，不靠 Prompt。
- 不得 push、force push、merge、`reset --hard`、`clean -fd`、刪除有未提交修改的 worktree。
- 終止程序前驗證 PID 身分。狀態目錄 `0700`、檔案 `0600`。
- 專案 `.qwen-plugin.json` 只允許白名單鍵（見 `docs/CONFIGURATION.md`）。
- 不修改使用者的 `~/.claude/` 設定，不影響其他 Plugin。

## 工作方式

- 修改後執行 `npm test`。測試只能使用 `tests/fixtures/mock-gateway.mjs`，並把 `QWEN_PLUGIN_HOME`、`QWEN_PLUGIN_KEYCHAIN_SERVICE` 指向暫存位置。
- 不要編造 Claude Code CLI 參數或 Plugin API；先用 `claude --help` 與實驗確認。
- 架構、設定、指令或安全控制變動時，同步更新 `PLAN.md`、`docs/`、`README.md`、`CHANGELOG.md`；狀態須誠實標示（實測 / Mock 測試 / 未驗證）。
- 不 commit secrets；未經要求不 commit / push；不覆蓋使用者既有檔案。
- 如果你是被 Qwen Plugin 委派的 Agent：遵守任務給定的檔案範圍；遇到權限拒絕不要嘗試繞過，直接回報；不要再呼叫 `/qwen:*` 或 `claude`（會被拒絕）。
- 文件 prose 用繁體中文；程式碼、註解、commit 訊息用英文。
