# 設定

設定 schema 定義於 `plugins/qwen/src/config/config.mjs`。本文件與其保持一致；schema 變動時必須同步更新。

## 1. 檔案位置

| 檔案 | 位置 | 說明 |
|---|---|---|
| 全域設定 | `<qwenHome>/config.json` | 由 `/qwen:setup`、`/qwen:config set`、`/qwen:model` 寫入 |
| 專案設定 | `<repo root>/.qwen-plugin.json` | 選用；只允許少數鍵（見第 4 節） |
| API Key | Keychain / libsecret / 環境變數 | **永遠不在設定檔中** |

`qwenHome` 的決定順序：

1. `QWEN_PLUGIN_HOME`（解析為絕對路徑）
2. `$XDG_CONFIG_HOME/qwen-plugin`（`XDG_CONFIG_HOME` 必須是絕對路徑）
3. `~/.config/qwen-plugin`

權限：目錄 `0700`（若既有目錄權限過寬且屬於目前使用者會被收緊），檔案 `0600`，以「暫存檔 + rename」原子寫入。狀態目錄若是 symlink 會被拒絕。Plugin 不會修改 `~/.claude/` 下的任何設定。

## 2. Schema（schemaVersion 2）

`/qwen:config keys` 可列出所有鍵、型別與是否允許專案覆寫。

| 鍵 | 型別 | 預設 | 範圍 / 允許值 | 專案可覆寫 |
|---|---|---|---|---|
| `schemaVersion` | integer | `2` | 必須為 `2` | 否 |
| `gateway.baseUrl` | string | `""` | `https://…`；`http://` 只限 loopback 且 `allowHttpLoopback=true`；不可含帳密、query、fragment；結尾的 `/v1` 或 `/v1/messages` 會被移除 | 否 |
| `gateway.authType` | enum | `"bearer"` | `bearer`（`Authorization: Bearer`）、`x-api-key` | 否 |
| `gateway.credentialProvider` | enum | `"auto"` | `auto`、`keychain`、`secret-tool`、`env` | 否 |
| `gateway.allowHttpLoopback` | boolean | `false` | 允許 `http://localhost`、`127.0.0.1`、`[::1]` | 否 |
| `gateway.requestTimeoutSeconds` | integer | `600` | 5–3600；單次請求逾時，套用於探測與 Agent runtime（`API_TIMEOUT_MS`） | 否 |
| `gateway.maxRetries` | integer | `2` | 0–10；Agent 請求失敗時對同一 Gateway 的重試次數（`CLAUDE_CODE_MAX_RETRIES`） | 否 |
| `gateway.disableExperimentalBetas` | boolean | `true` | 為 `true` 時 Runtime 設定 `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS=1` | 否 |
| `models.default` | string | `""` | 合法模型 ID（見第 3 節） | **是** |
| `models.available` | string[] | `[]` | 每項須為合法模型 ID；自動探索時會被覆寫 | 否 |
| `models.autoDiscovery` | boolean | `true` | 是否以 `GET /v1/models` 探索 | 否 |
| `runtime.provider` | enum | `"claude-code"` | `claude-code`、`opencode`（**尚未實作**，fail closed） | 否 |
| `runtime.claudePath` | string | `""` | 空字串 = 從 `PATH` 的絕對路徑項目尋找 `claude`；否則必須是絕對路徑 | 否 |
| `runtime.timeoutSeconds` | integer | `1800` | 30–86400 | **是** |
| `runtime.maxTurns` | integer | `150` | 1–500；一次模型回應算一回合 | **是** |
| `runtime.effort` | enum | `"auto"` | `auto`、`low`、`medium`、`high`、`xhigh`、`max`；以 `--effort` 傳給 Claude Code。`auto` = 審查 `high`、其他 `low`。`/qwen:resume` 沿用前一個 Job 以 `--effort` 指定的值，優先於此設定。是否生效取決於 Gateway 與模型 | **是** |
| `runtime.maxConcurrentJobs` | integer | `1` | 1–16 | 否 |
| `runtime.autocompactTokens` | integer | `0` | `0`（使用 160000）或 100000–10000000；以 `--autocompact` 傳給 Claude Code（CLI 要求至少 100k），1–99999 會被拒絕。應低於模型的實際上限 | 否 |
| `runtime.sandbox` | boolean | `true` | 啟用 Claude Code sandbox（Linux 需要 bubblewrap + socat） | 否 |
| `runtime.allowLocalServer` | boolean | `false` | 寫入任務可啟動本機伺服器（`npm start`、`npm run dev` 等）。**開啟後也能連到這台電腦的所有本機服務**，見 `docs/SECURITY.md` | 否 |
| `security.allowCloudFallback` | boolean | `false` | **只能為 `false`** | 否 |
| `security.defaultPermissionMode` | enum | `"read-only"` | `read-only`、`write` | 否 |
| `security.telemetry` | boolean | `false` | **只能為 `false`** | 否 |
| `security.allowedBashCommands` | string[] | 見第 5 節 | Claude Code 權限規則語法（不含 `Bash(` `)`）；不可為空字串或 `*`，不可含括號 | 否 |
| `security.deniedBashCommands` | string[] | 見第 5 節 | 同上；deny 優先於 allow | 否 |
| `security.allowedNetworkDomains` | string[] | `[]` | sandbox 中 Bash 可連線的網域（`example.com` 或 `*.example.com`） | 否 |
| `worktree.enabled` | boolean | `true` | `false` 時拒絕 `--worktree` | 否 |
| `worktree.root` | string | `""` | 空字串 = `<repo 上層>/<repo 名稱>-worktrees` | 否 |
| `worktree.branchPrefix` | string | `"qwen/"` | Job branch = `<prefix><job-id>`，須通過 `git check-ref-format` | **是** |
| `worktree.autoCommit` | boolean | `true` | Job 成功時在 job branch 上 commit 變更 | 否 |
| `worktree.autoMerge` | boolean | `false` | **只能為 `false`** | 否 |
| `results.returnMode` | enum | `"summary"` | `full`、`summary`、`local` | **是** |
| `results.maxOutputChars` | integer | `20000` | 1000–1000000；`full` 模式下訊息與 diff 的截斷長度 | 否 |

### 驗證

`saveGlobalConfig` 寫入前會完整驗證；任何錯誤都會拒絕寫入。硬性不變式：`allowCloudFallback`、`telemetry`、`autoMerge` 必須為 `false`。

### 範例

```json
{
  "schemaVersion": 2,
  "gateway": {
    "baseUrl": "https://gateway.example.internal",
    "authType": "bearer",
    "credentialProvider": "auto",
    "allowHttpLoopback": false,
    "requestTimeoutSeconds": 600,
    "maxRetries": 2,
    "disableExperimentalBetas": true
  },
  "models": { "default": "qwen4:35b-a3b", "available": ["qwen4:35b-a3b"], "autoDiscovery": true },
  "runtime": { "provider": "claude-code", "claudePath": "", "timeoutSeconds": 1800, "maxTurns": 150, "effort": "auto", "maxConcurrentJobs": 1, "autocompactTokens": 0, "sandbox": true, "allowLocalServer": false },
  "security": { "allowCloudFallback": false, "defaultPermissionMode": "read-only", "telemetry": false, "allowedBashCommands": ["..."], "deniedBashCommands": ["..."], "allowedNetworkDomains": [] },
  "worktree": { "enabled": true, "root": "", "branchPrefix": "qwen/", "autoCommit": true, "autoMerge": false },
  "results": { "returnMode": "summary", "maxOutputChars": 20000 }
}
```

## 3. 模型 ID

正規表示式：`^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$`。支援含冒號的 Ollama 名稱（例如 `qwen4:35b-a3b`）。模型名稱沒有任何硬編碼預設值。

- `/qwen:model <id>` 設定預設模型；不在探索清單中時會警告但仍儲存。
- `/qwen:models` 在 `autoDiscovery=true` 且 Gateway 提供 `GET /v1/models` 時更新 `models.available`；Gateway 回應 404/405/501 時視為不支援，改用設定中的清單。
- 每個 Job 可用 `--model <id>` 覆寫。只影響 Qwen Job，不影響主 Claude Session 的模型。

## 4. 專案設定 `.qwen-plugin.json`

放在 repository 根目錄，只允許以下鍵：

- `models.default`
- `runtime.timeoutSeconds`
- `runtime.maxTurns`
- `runtime.effort`
- `results.returnMode`（只能比全域設定更嚴格：`full` < `summary` < `local`）
- `worktree.branchPrefix`

其他任何鍵（例如 `gateway.baseUrl`、`security.*`、`runtime.sandbox`）都會被**忽略並產生警告**——任何可能改變流量目的地、放寬權限或降低安全性的設定只能放在全域設定，避免惡意 repository 改寫讀取它的 Agent。覆寫值若驗證失敗，會退回全域值並產生警告。Agent 無法編輯 `.qwen-plugin.json`（受保護路徑）。

```json
{
  "models": { "default": "qwen4:35b-a3b" },
  "runtime": { "timeoutSeconds": 3600, "maxTurns": 80 },
  "results": { "returnMode": "local" }
}
```

## 5. Bash 規則預設值

**允許**（只在 write 模式）：`git status/diff/log/show/rev-parse/ls-files`、`git branch --show-current`、`ls`、`pwd`、`wc`、`npm test`、`npm run test/lint/build/typecheck`、`npx tsc/vitest/jest`、`pnpm test`、`yarn test`、`node --test`、`node --check`、`pytest`/`python -m pytest`、`go test/build/vet`、`cargo test/build/check`、`make`、`make test`、`make build`。

**拒絕**：`git push`、`git reset --hard`、`git clean`、`git checkout --`、`git restore`、`git rebase`、`git merge`、`git branch -d/-D`、`git worktree`、`git remote`、`git config`、`git commit`、`git tag`、`git stash`、`sudo`、`su`、`rm -rf`、`chmod`、`chown`、`curl`、`wget`、`ssh`、`scp`、`nc`、`security`、`osascript`、`open`、`npm publish/install/i`、`pnpm add`、`yarn add`、`pip install`、`claude`、`env`、`printenv`。

`node --check` 可透過 `--import` 等參數執行程式碼，能力等同已允許的 `node --test`，同樣受 sandbox 限制，不應視為純唯讀指令。

完整清單見 `DEFAULT_ALLOWED_BASH` / `DEFAULT_DENIED_BASH`。複合指令（`a && b`）的每一段都必須被允許。

## 6. 憑證提供者（Credential providers）

| provider | 平台 | 讀取 | 寫入 |
|---|---|---|---|
| `keychain` | macOS | `/usr/bin/security find-generic-password -s <service> -a gateway-api-key -w` | `security -i`（命令經 stdin，Key 不出現在 argv） |
| `secret-tool` | Linux（libsecret） | `secret-tool lookup service <service> account gateway-api-key` | `secret-tool store`（Key 經 stdin） |
| `env` | 任何 | `QWEN_GATEWAY_API_KEY` | 唯讀；需自行 export |
| `auto` | — | macOS → `keychain`；Linux 有 `secret-tool` → `secret-tool`；否則 `env` | |

- **只要設定了 `QWEN_GATEWAY_API_KEY`，它永遠優先**於設定的 provider。
- Keychain / libsecret 的 service 名稱預設為 `qwen-plugin-cc`，account 為 `gateway-api-key`。
- Key 格式限制：4–4096 個可列印 ASCII 字元，不可含空白、引號、反斜線。
- 輸入方式：macOS 原生隱藏輸入對話框（osascript）；否則在互動式終端機中隱藏輸入；兩者皆不可用時，請在自己的終端機執行 `node "<plugin>/scripts/qwen-companion.mjs" setup --set-key`。
- 刪除：`/qwen:config delete-key`。

## 7. 環境變數

| 變數 | 用途 |
|---|---|
| `QWEN_PLUGIN_HOME` | 覆寫狀態目錄（設定、Job、runtime config dir）。測試必用 |
| `QWEN_GATEWAY_API_KEY` | Gateway API Key；設定後優先於任何 provider |
| `QWEN_PLUGIN_KEYCHAIN_SERVICE` | 覆寫 Keychain / libsecret 的 service 名稱（預設 `qwen-plugin-cc`）。測試用，避免碰觸使用者真實項目 |
| `QWEN_PLUGIN_NO_GUI` | 設定後在 macOS 不顯示原生對話框，改用 TTY 隱藏輸入 |
| `QWEN_DEBUG` | 錯誤時將（經 redact 的）stack trace 輸出到 stderr |
| `XDG_CONFIG_HOME` | 未設定 `QWEN_PLUGIN_HOME` 時決定狀態目錄 |
| `NODE_EXTRA_CA_CERTS`、`SSL_CERT_FILE`、`SSL_CERT_DIR` | 私有 CA；會傳給 Runtime 子程序 |
| `HTTPS_PROXY`、`HTTP_PROXY`、`NO_PROXY`（含小寫） | 代理設定；會傳給 Runtime 子程序 |

內部使用（不要手動設定）：`QWEN_PLUGIN_DEPTH`（遞迴防護）、`QWEN_PLUGIN_JOB_ID`。

`NODE_TLS_REJECT_UNAUTHORIZED=0` 會使 Plugin 拒絕連線 Gateway。

## 8. 版本遷移

- `schemaVersion` 缺少或小於 1（`qwen.md` 中的草稿格式）→ 補上預設值並升級為 1，載入時自動寫回。
- `schemaVersion` 1 → 2：`runtime.maxTurns` 若為舊預設值 50 改為 150；`security.allowedBashCommands` 若未修改過則加入 `node --check *`。改過的值不動。
- `schemaVersion` 大於目前支援版本 → 拒絕載入，請升級 Plugin。
- 未來版本的遷移在 `migrateConfig` 中逐版處理。

## 9. 指令

```text
/qwen:config                    顯示有效設定（全域 + 專案覆寫）與 API Key 狀態（不顯示值）
/qwen:config show --json
/qwen:config keys               列出所有鍵、型別、範圍、是否可專案覆寫
/qwen:config get <key>          讀取全域設定值（不含專案覆寫）
/qwen:config set <key> <value>  boolean: true/false/1/0/yes/no/on/off；string[]: 逗號分隔或 JSON 陣列
/qwen:config reset <key>        恢復單一鍵的預設值
/qwen:config delete-key         從憑證儲存刪除 API Key
```
