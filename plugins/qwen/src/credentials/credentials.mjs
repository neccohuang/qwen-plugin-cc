// @ts-check
// Gateway API key storage. The key is never passed on a command line, never
// written to config/job files and never printed. Providers:
//   keychain    macOS login keychain via /usr/bin/security (secret sent on stdin)
//   secret-tool Linux libsecret (secret sent on stdin)
//   env         QWEN_GATEWAY_API_KEY in the environment (read-only)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { registerSecret } from "../security/redact.mjs";

export const ENV_KEY = "QWEN_GATEWAY_API_KEY";
const ACCOUNT = "gateway-api-key";

function service() {
  // Overridable so tests never touch the user's real entry.
  return process.env.QWEN_PLUGIN_KEYCHAIN_SERVICE || "qwen-plugin-cc";
}

function which(cmd) {
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const p = path.join(dir, cmd);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {}
  }
  return null;
}

/** Characters accepted in a key. Rejects whitespace/quotes so it is safe for `security -i`. */
export function validateKeyShape(key) {
  if (typeof key !== "string" || key.length < 4 || key.length > 4096) return "API key must be 4-4096 characters";
  if (!/^[\x21-\x7e]+$/.test(key) || /["\\']/.test(key)) return "API key may only contain printable ASCII without spaces, quotes or backslashes";
  return null;
}

/** Which provider is actually in use for this config. */
export function resolveProvider(config) {
  const p = config.gateway.credentialProvider;
  if (p !== "auto") return p;
  if (process.platform === "darwin") return "keychain";
  if (process.platform === "linux" && which("secret-tool")) return "secret-tool";
  return "env";
}

/**
 * @returns {{ key: string|null, provider: string, source: string, error?: string }}
 */
export function getApiKey(config) {
  // An explicit env var always wins (CI, Linux without libsecret).
  if (process.env[ENV_KEY]) {
    const key = process.env[ENV_KEY];
    registerSecret(key);
    return { key, provider: "env", source: `environment variable ${ENV_KEY}` };
  }
  const provider = resolveProvider(config);
  if (provider === "keychain") {
    if (process.platform !== "darwin") return { key: null, provider, source: "keychain", error: "keychain provider requires macOS" };
    const r = spawnSync("/usr/bin/security", ["find-generic-password", "-s", service(), "-a", ACCOUNT, "-w"], { encoding: "utf8" });
    if (r.status !== 0) return { key: null, provider, source: `macOS Keychain (service ${service()})`, error: "no API key stored" };
    const key = r.stdout.replace(/\r?\n$/, "");
    registerSecret(key);
    return { key, provider, source: `macOS Keychain (service ${service()})` };
  }
  if (provider === "secret-tool") {
    const r = spawnSync("secret-tool", ["lookup", "service", service(), "account", ACCOUNT], { encoding: "utf8" });
    if (r.error || r.status !== 0 || !r.stdout) return { key: null, provider, source: "libsecret (secret-tool)", error: "no API key stored" };
    const key = r.stdout.replace(/\r?\n$/, "");
    registerSecret(key);
    return { key, provider, source: "libsecret (secret-tool)" };
  }
  return { key: null, provider: "env", source: `environment variable ${ENV_KEY}`, error: `${ENV_KEY} is not set` };
}

/** Store a key with the configured provider. Never throws with the key in the message. */
export function setApiKey(config, key) {
  const shapeError = validateKeyShape(key);
  if (shapeError) throw new Error(shapeError);
  registerSecret(key);
  const provider = resolveProvider(config);
  if (provider === "keychain") {
    // `security -i` reads commands from stdin, so the secret never appears in argv / ps.
    const cmd = `add-generic-password -U -s ${service()} -a ${ACCOUNT} -l "Qwen Plugin gateway API key" -w "${key}"\n`;
    const r = spawnSync("/usr/bin/security", ["-i"], { input: cmd, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`failed to store key in macOS Keychain (exit ${r.status})`);
    const check = getApiKey({ ...config, gateway: { ...config.gateway, credentialProvider: "keychain" } });
    if (check.key !== key) throw new Error("key was not stored in macOS Keychain");
    return { provider, source: check.source };
  }
  if (provider === "secret-tool") {
    const r = spawnSync("secret-tool", ["store", "--label=Qwen Plugin gateway API key", "service", service(), "account", ACCOUNT], { input: key, encoding: "utf8" });
    if (r.error || r.status !== 0) throw new Error(`failed to store key with secret-tool (exit ${r.status})`);
    return { provider, source: "libsecret (secret-tool)" };
  }
  throw new Error(`credential provider "env" is read-only: export ${ENV_KEY} in the environment that launches Claude Code`);
}

export function deleteApiKey(config) {
  const provider = resolveProvider(config);
  if (provider === "keychain") {
    const r = spawnSync("/usr/bin/security", ["delete-generic-password", "-s", service(), "-a", ACCOUNT], { encoding: "utf8" });
    return r.status === 0;
  }
  if (provider === "secret-tool") {
    const r = spawnSync("secret-tool", ["clear", "service", service(), "account", ACCOUNT], { encoding: "utf8" });
    return r.status === 0;
  }
  return false;
}

/**
 * Ask the human for the key without it ever passing through Claude.
 * macOS: native dialog with hidden input. Otherwise: hidden TTY prompt.
 * @returns {Promise<{ key: string|null, method: string, cancelled?: boolean, unavailable?: string }>}
 */
export async function promptForKey({ gatewayUrl = "" } = {}) {
  if (process.platform === "darwin" && !process.env.QWEN_PLUGIN_NO_GUI) {
    const msg = `Enter the API key (token) for your Qwen gateway${gatewayUrl ? `\n${gatewayUrl}` : ""}.\n\nIt is stored in your macOS Keychain and is never shown to Claude.`;
    const script = [
      "on run argv",
      "set r to display dialog (item 1 of argv) default answer \"\" with hidden answer with title \"Qwen Plugin\" buttons {\"Cancel\", \"Save\"} default button \"Save\" cancel button \"Cancel\" with icon note",
      "return text returned of r",
      "end run",
    ];
    const args = script.flatMap((l) => ["-e", l]);
    const r = spawnSync("/usr/bin/osascript", [...args, msg], { encoding: "utf8", timeout: 300000 });
    if (r.status === 0) return { key: r.stdout.replace(/\r?\n$/, ""), method: "macos-dialog" };
    if (/-128|User canceled/i.test(r.stderr || "")) return { key: null, method: "macos-dialog", cancelled: true };
    // fall through to TTY on any other failure (e.g. no GUI session)
  }
  if (process.stdin.isTTY && process.stderr.isTTY) {
    const key = await readHidden("Qwen gateway API key (input hidden): ");
    return { key, method: "tty" };
  }
  return {
    key: null,
    method: "none",
    unavailable: "No GUI dialog or interactive terminal is available to enter the key safely.",
  };
}

function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    let value = "";
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (ch) => {
      for (const c of ch) {
        if (c === "\r" || c === "\n" || c === "\u0004") {
          cleanup();
          process.stderr.write("\n");
          resolve(value);
          return;
        }
        if (c === "\u0003") {
          cleanup();
          process.stderr.write("\n");
          reject(new Error("cancelled"));
          return;
        }
        if (c === "\u007f" || c === "\b") value = value.slice(0, -1);
        else value += c;
      }
    };
    const cleanup = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode?.(false);
      stdin.pause();
    };
    stdin.on("data", onData);
  });
}
