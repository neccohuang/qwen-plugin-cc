// @ts-check
// Asks the user whether the login window may use its login on further sites to
// download files. Asked by the process that owns the window, so neither the
// agent nor the conversation can answer.
import { spawn, spawnSync } from "node:child_process";

const TIMEOUT_SECONDS = 300;

/** @typedef {{ allow: string[], all: boolean, stop: boolean }} Answer */

const TEXT = {
  en: {
    prompt: (/** @type {string} */ site) => `Qwen wants to use the login in the Qwen window to download files that ${site} links to on other sites.\n\nSelect the sites to allow (hold ⌘ for several). Sites you do not select are skipped. Do not allow sites that have nothing to do with your download, such as mail or banking.`,
    files: (/** @type {number} */ n) => (n === 1 ? "1 file" : `${n} files`),
    all: "★ Allow all sites in this session, do not ask again",
    ok: "Allow selected",
    stop: "Refuse all",
    sure: "Allow every site?\n\nFiles can then be downloaded with any login in this window without asking. If you signed in with Google, Facebook or a similar account, that login is included.\n\nThis ends when the window is closed or the session ends. Your normal Chrome is not affected.",
    yes: "Allow all",
    no: "Back",
  },
  zh: {
    prompt: (/** @type {string} */ site) => `Qwen 想用 Qwen 視窗中的登入狀態，從其他網站下載 ${site} 連結的檔案。\n\n請選擇要允許的網站（按住 ⌘ 可多選），沒選的會跳過。與下載內容無關的網站（例如信箱、銀行）請不要允許。`,
    files: (/** @type {number} */ n) => `${n} 個檔案`,
    all: "★ 這個 session 全部允許，不再詢問",
    ok: "允許選取的項目",
    stop: "全部拒絕",
    sure: "要允許所有網站嗎？\n\n之後會直接使用這個視窗中的任何登入狀態下載檔案，不再詢問。如果您是用 Google、Facebook 等帳號登入，也包含那個帳號的登入狀態。\n\n關閉視窗或 session 結束時失效。不影響您平常使用的 Chrome。",
    yes: "全部允許",
    no: "返回",
  },
};

function language() {
  if (process.platform !== "darwin") return "en";
  const r = spawnSync("/usr/bin/defaults", ["read", "-g", "AppleLanguages"], { encoding: "utf8", timeout: 3000 });
  return /^\(\s*"?zh/.test(r.stdout ?? "") ? "zh" : "en";
}

/** The answer of the list -> what is allowed. Exported for tests. @returns {Answer} */
export function readAnswer(/** @type {string} */ out, /** @type {Map<string, string>} */ labels, /** @type {string} */ all) {
  const picked = out.split("\n").map((l) => l.trim()).filter(Boolean);
  return { allow: picked.flatMap((p) => labels.get(p) ?? []), all: picked.includes(all), stop: false };
}

/** @type {Set<import("node:child_process").ChildProcess>} */
const dialogs = new Set();
/** Close open questions, when the window goes away. */
export const closeDialogs = () => dialogs.forEach((d) => d.kill());

/** @param {string[]} script @param {string[]} args @returns {Promise<string | null>} null: cancelled, timed out or not possible */
function osascript(script, args) {
  return new Promise((ok) => {
    const c = spawn("/usr/bin/osascript", [...script.flatMap((l) => ["-e", l]), ...args], { stdio: ["ignore", "pipe", "ignore"], timeout: TIMEOUT_SECONDS * 1000 });
    dialogs.add(c);
    let out = "";
    c.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    c.on("error", () => ok(null));
    c.on("close", (code) => {
      dialogs.delete(c);
      ok(code === 0 ? out : null);
    });
  });
}

/**
 * No answer, a closed dialog and every error mean no.
 * @param {string} site @param {Record<string, number>} hosts host -> number of files
 * @returns {Promise<Answer>}
 */
export async function askLoginUse(site, hosts) {
  const none = { allow: [], all: false, stop: true };
  if (process.platform !== "darwin" || process.env.QWEN_PLUGIN_NO_GUI) return none;
  const t = TEXT[language()];
  const labels = new Map(Object.entries(hosts).map(([h, n]) => [`${h}  (${t.files(n)})`, h]));
  for (;;) {
    const out = await osascript([
      "on run argv",
      "activate",
      "set r to choose from list (items 4 thru -1 of argv) with title \"Qwen Plugin\" with prompt (item 1 of argv) OK button name (item 2 of argv) cancel button name (item 3 of argv) with multiple selections allowed and empty selection allowed",
      "if r is false then error number -128",
      "set AppleScript's text item delimiters to linefeed",
      "return r as text",
      "end run",
    ], [t.prompt(site), t.ok, t.stop, ...labels.keys(), t.all]);
    if (out === null) return none;
    const answer = readAnswer(out, labels, t.all);
    if (!answer.all) return answer;
    const sure = await osascript([
      "on run argv",
      "activate",
      `set r to display dialog (item 1 of argv) with title "Qwen Plugin" buttons {item 3 of argv, item 2 of argv} default button (item 3 of argv) with icon caution giving up after ${TIMEOUT_SECONDS - 10}`,
      "if gave up of r then error number -128",
      "return button returned of r",
      "end run",
    ], [t.sure, t.yes, t.no]);
    if (sure === null) return none;
    if (sure.trim() === t.yes) return answer;
  }
}
