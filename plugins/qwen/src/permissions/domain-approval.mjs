// @ts-check
// Network access for one job, approved by the person at the computer. The
// question is asked by the plugin itself, not through the conversation, so
// neither a model nor a permission mode can answer it.
import { spawnSync } from "node:child_process";
import net from "node:net";
import { NPM_REGISTRY } from "./profiles.mjs";

const MAX_DOMAINS = 5;
const TIMEOUT_SECONDS = 120;

/** Exact public host names only: no wildcards, addresses or local names. @returns {string[]} */
export function checkDomains(/** @type {unknown} */ list) {
  const raw = Array.isArray(list) ? list : [list];
  const out = [...new Set(raw.flatMap((d) => String(d).split(",")).map((d) => d.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean))];
  for (const d of out) {
    const labels = d.split(".");
    const ok = labels.length > 1 && d.length <= 253 && labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) && /[a-z]/.test(labels[labels.length - 1]);
    if (!ok || net.isIP(d) || /\.(local|localhost|internal|lan|home|arpa|test)$/.test(d)) throw new Error(`--allow-domain needs an exact public host name such as ${NPM_REGISTRY}, not "${d.slice(0, 100)}"`);
  }
  if (out.length > MAX_DOMAINS) throw new Error(`at most ${MAX_DOMAINS} domains per job`);
  return out;
}

/** @param {{ domains: string[], kind: string, workDir: string }} p */
export function approvalText({ domains, kind, workDir }) {
  return [
    `A Qwen ${kind} job asks for internet access to:`,
    "",
    ...domains.map((d) => `    ${d}`),
    "",
    `It can read the files in:\n${workDir}`,
    "",
    "Programs it runs could send those files to the site(s) above.",
    ...(domains.includes(NPM_REGISTRY) ? ["It may also install npm packages (their install scripts stay off)."] : []),
    "This applies to this job only.",
  ].join("\n");
}

/**
 * Ask in a native dialog. Anything but a click on "Allow" means no.
 * @param {{ domains: string[], kind: string, workDir: string }} p
 * @param {{ timeoutSeconds?: number }} [opts]
 * @returns {"allowed"|"denied"|"unavailable"}
 */
export function askForDomains(p, { timeoutSeconds = TIMEOUT_SECONDS } = {}) {
  if (process.platform !== "darwin" || process.env.QWEN_PLUGIN_NO_GUI) return "unavailable";
  const script = [
    "on run argv",
    `set r to display dialog (item 1 of argv) with title "Qwen Plugin" buttons {"Don't Allow", "Allow for This Job"} default button "Don't Allow" cancel button "Don't Allow" with icon caution giving up after ${timeoutSeconds}`,
    "if gave up of r then return \"timeout\"",
    "return button returned of r",
    "end run",
  ];
  const r = spawnSync("/usr/bin/osascript", [...script.flatMap((l) => ["-e", l]), approvalText(p)], { encoding: "utf8", timeout: (timeoutSeconds + 10) * 1000 });
  if (r.status === 0) return r.stdout.trim() === "Allow for This Job" ? "allowed" : "denied";
  return /-128|User canceled/i.test(r.stderr || "") ? "denied" : "unavailable";
}
