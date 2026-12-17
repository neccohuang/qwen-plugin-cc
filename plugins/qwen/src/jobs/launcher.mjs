// @ts-check
// Turns a CLI request / delegation envelope into a persisted job and starts a
// detached worker for it.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { sameIdentity } from "./process.mjs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadEffectiveConfig, isValidModelId } from "../config/config.mjs";
import { getApiKey } from "../credentials/credentials.mjs";
import { getProvider } from "../runtime/index.mjs";
import { repoRoot, projectId as computeProjectId, currentBranch, headCommit } from "../git/git.mjs";
import { collectReviewContext } from "../git/review-context.mjs";
import { createJobWorktree, useExistingWorktree } from "../worktree/worktree.mjs";
import { researchDir, resolveOutDir, defaultOutDir } from "../web/deliver.mjs";
import { askForDomains, checkDomains } from "../permissions/domain-approval.mjs";
import { confirmLogin, loginSupported, onSite, openLogin, siteOf } from "../web/login-browser.mjs";
import { validateScope } from "../permissions/profiles.mjs";
import { buildAnswerPrompt, buildTaskPrompt } from "../prompts/builder.mjs";
import { MAX_ANSWERS } from "../results/result.mjs";
import { createJob, newJobId, readJobFile, writeJobFile, listJobs, ACTIVE, resolveJobRef, reconcile, jobDir, withStoreLock } from "./store.mjs";

export const READ_ONLY_KINDS = new Set(["review", "adversarial-review"]);
export const KINDS = new Set(["task", "implement", "fix", "rescue", "test", "review", "adversarial-review", "research", "download"]);
/** Kinds with web access and without access to the project. */
export const WEB_KINDS = new Set(["research", "download"]);

export class UserError extends Error {}

export function assertNotNested() {
  if (process.env.QWEN_PLUGIN_DEPTH) {
    throw new UserError("recursive delegation refused: this command is running inside a Qwen job (QWEN_PLUGIN_DEPTH is set)");
  }
}

/**
 * Reasoning effort for a job. Deep reasoning helps reviews; when writing code,
 * Qwen tends to draft whole files inside hidden reasoning and stop there.
 * @param {string} kind
 * @param {string} effort
 */
export function effortFor(kind, effort) {
  if (effort !== "auto") return effort;
  return READ_ONLY_KINDS.has(kind) ? "high" : "low";
}

/**
 * @param {{
 *  kind: string, task: string, cwd: string,
 *  write?: boolean, readOnly?: boolean, model?: string,
 *  worktree?: boolean, worktreePath?: string, uncommitted?: "include"|"exclude",
 *  timeoutSeconds?: number, maxTurns?: number, effort?: string, scope?: string[], base?: string,
 *  out?: string, login?: string, allowDomains?: string[], resume?: string, returnMode?: string,
 *  codingStandards?: string, architectureConstraints?: string, acceptanceCriteria?: string[]|string, testRequirements?: string[]|string,
 *  answer?: boolean, parentSessionId?: string|null, extraWarnings?: string[],
 * }} req
 */
export async function prepareJob(req, { ask = askForDomains, confirm = confirmLogin } = {}) {
  assertNotNested();
  if (!KINDS.has(req.kind)) throw new UserError(`unknown task kind: ${req.kind}`);
  await reconcile();
  const cwd = fs.realpathSync.native(req.cwd);
  const root = repoRoot(cwd) ?? cwd;
  const { config, warnings } = loadEffectiveConfig(root);
  warnings.push(...(req.extraWarnings ?? []));

  // ---- resume -------------------------------------------------------------
  let prev = null;
  if (req.resume) {
    prev = resolveJobRef(req.resume === true ? "latest" : req.resume, {
      projectId: computeProjectId(root),
      predicate: (j) => !!j.agent_session_id && !ACTIVE.has(j.status),
    });
    if (!prev.agent_session_id) throw new UserError(`job ${prev.job_id} has no agent session to resume`);
    if (prev.working_directory && !fs.existsSync(prev.working_directory)) throw new UserError(`working directory of ${prev.job_id} no longer exists: ${prev.working_directory}`);
  }

  // ---- answer to a question --------------------------------------------------
  // Given by the orchestrator on its own, so it can never widen what the job may
  // do: everything is taken over from the job that asked.
  let question = "";
  if (req.answer) {
    if (!prev) throw new UserError("answer needs --job-id");
    if (prev.status !== "needs_help") throw new UserError(`job ${prev.job_id} has no open question (status: ${prev.status})`);
    const { help, files_changed: changed } = JSON.parse(readJobFile(prev.job_id, "result.json") ?? "{}");
    if (!help) throw new UserError(`the question of job ${prev.job_id} could not be read`);
    if (help.type === "permission") throw new UserError(`job ${prev.job_id} asks for a permission. Only the user can give it: ask them, then use resume`);
    if (prev.return_mode === "local") throw new UserError(`job ${prev.job_id} keeps its content on this computer; only the user can answer it, with /qwen:resume`);
    if ((prev.help_round ?? 0) >= MAX_ANSWERS) throw new UserError(`job ${prev.job_id} already got ${MAX_ANSWERS} answers and is still stuck. Report this to the user instead of answering again`);
    question = help.question;
    if (changed?.length) warnings.push(`files from before the question are listed in ${prev.job_id}`);
    req = {
      task: req.task, cwd: req.cwd, resume: req.resume, answer: true, parentSessionId: req.parentSessionId,
      kind: prev.kind, effort: prev.effort, timeoutSeconds: prev.timeout_seconds, maxTurns: prev.max_turns,
      // Consent to a domain covers one job: this asks the user again.
      allowDomains: prev.allowed_domains,
    };
  }

  // ---- permission mode ----------------------------------------------------
  if (req.write && req.readOnly) throw new UserError("--write and --read-only are mutually exclusive");
  let mode = prev?.permission_mode ?? config.security.defaultPermissionMode;
  if (req.write) mode = "write";
  if (req.readOnly) mode = "read-only";
  // Web access stays with research jobs, and research jobs never reach the project.
  const web = prev ? prev.permission_mode === "web" : WEB_KINDS.has(req.kind);
  if (WEB_KINDS.has(req.kind) && !web) throw new UserError(`job ${prev.job_id} worked on your project and cannot be continued with web access; start a new /qwen:${req.kind}`);
  if (web) {
    if (req.write || req.worktree || req.worktreePath || req.scope?.length || req.base) throw new UserError("web jobs have no access to your project: --write, --worktree, --scope and --base do not apply. Use --out <folder> to choose where downloads go.");
    if (READ_ONLY_KINDS.has(req.kind)) throw new UserError("a web job cannot be continued as a review");
    mode = "web";
    // "Now download the pictures" may follow a summary.
    req = { ...req, kind: WEB_KINDS.has(req.kind) ? req.kind : prev.kind, login: req.login ?? prev?.web_login?.url };
    if (req.out && req.kind !== "download") throw new UserError("--out only applies to /qwen:download; /qwen:research saves no files");
  } else if (req.out || req.login) throw new UserError("--out and --login only apply to /qwen:download and /qwen:research");
  let outDir = null;
  if (READ_ONLY_KINDS.has(req.kind)) {
    if (req.write) throw new UserError(`/qwen:${req.kind} is always read-only; --write is not allowed`);
    mode = "read-only";
  }

  let domains = /** @type {string[]} */ ([]);
  if (req.allowDomains?.length) {
    if (mode !== "write") throw new UserError(web ? "web jobs already have web access; --allow-domain does not apply" : "--allow-domain only applies to write jobs; read-only jobs run no commands");
    if (!config.runtime.sandbox) throw new UserError("--allow-domain needs the sandbox (runtime.sandbox=true)");
    try {
      domains = checkDomains(req.allowDomains);
    } catch (err) {
      throw new UserError(/** @type {Error} */ (err).message);
    }
  }
  if (prev && mode === "write" && !req.write && !req.answer) warnings.push(`continues with the write access given to ${prev.job_id}; use --read-only to only ask questions`);

  // ---- gateway / runtime / credentials preflight ---------------------------
  if (!config.gateway.baseUrl) throw new UserError("the gateway is not configured. Run /qwen:setup first.");
  const provider = getProvider(config.runtime.provider);
  const det = provider.detect(config);
  if (!det.available) throw new UserError(`runtime ${provider.name} unavailable: ${det.error}`);
  const cred = getApiKey(config);
  if (!cred.key) throw new UserError(`no gateway API key (${cred.source}: ${cred.error}). Run /qwen:setup.`);

  // Only an effort the user chose carries over. The level "auto" resolved to
  // belongs to the old kind: a review's "high" must not reach the job that fixes it.
  const requestedEffort = (req.answer ? null : req.effort) ?? prev?.effort_requested ?? null;

  // ---- model --------------------------------------------------------------
  const model = req.model ?? prev?.model ?? config.models.default;
  if (!model) throw new UserError("no model selected. Run /qwen:model <id> or pass --model.");
  if (!isValidModelId(model)) throw new UserError(`invalid model id: ${model}`);
  if (config.models.available.length && !config.models.available.includes(model)) {
    warnings.push(`model ${model} is not in models.available (${config.models.available.join(", ")}); the gateway will decide`);
  }

  // ---- scope --------------------------------------------------------------
  const scope = req.scope ?? prev?.scope ?? [];
  for (const s of scope) {
    const e = validateScope(s);
    if (e) throw new UserError(e);
  }

  // Asked before anything is created. A resumed job has to ask again.
  if (domains.length) {
    const answer = ask({ domains, kind: req.kind, workDir: prev?.working_directory ?? cwd });
    if (answer === "unavailable") throw new UserError(`no dialog could be opened to ask for access to ${domains.join(", ")}, so nothing was started. Without a desktop, you can allow domains permanently yourself: /qwen:config set security.allowedNetworkDomains '["${domains[0]}"]'`);
    if (answer !== "allowed") throw new UserError(`access to ${domains.join(", ")} was not allowed, so nothing was started`);
    warnings.push(`you allowed network access to ${domains.join(", ")} for this job`);
  }

  if (web && !req.task.trim()) throw new UserError("missing task description");
  const newId = newJobId();
  let webLogin = null;
  if (req.login) {
    const session = req.parentSessionId ?? newId;
    try {
      const unsupported = loginSupported();
      if (unsupported) throw new Error(unsupported);
      const site = siteOf(req.login);
      if (!req.login.startsWith("https://") && process.env.QWEN_WEB_TEST_ALLOW_LOOPBACK !== "1") throw new Error("--login needs an https address");
      for (const u of req.task.match(/https?:\/\/[^\s"'<>，。）)]+/g) ?? []) if (!onSite(u, site)) warnings.push(`${u} is not part of ${site} and cannot be opened in this job`);
      const w = await openLogin({ url: req.login, session, confirm });
      // Without a session there is nothing to tie the window to: close it after the job.
      webLogin = { dir: w.dir, site: w.site, url: req.login, single: !req.parentSessionId };
      warnings.push(`pages were read with your login to ${w.site}; the answer is returned to this conversation (use --return-mode local to keep it on this computer)`);
    } catch (err) {
      throw new UserError(/** @type {Error} */ (err).message);
    }
  }

  const jobId = newId;
  const projectId = computeProjectId(root);

  // ---- working directory / worktree --------------------------------------
  let workDir = cwd;
  if (web) {
    try {
      outDir = req.kind !== "download" ? null : req.out ? resolveOutDir(req.out, { cwd, root }) : prev?.out_dir ?? defaultOutDir(jobId);
    } catch (err) {
      throw new UserError(/** @type {Error} */ (err).message);
    }
    if (!prev) workDir = researchDir(jobId);
  }
  let wt = null;
  let owned = false; // created by the plugin -> may be auto-committed / cleaned up
  if (prev) {
    workDir = prev.working_directory;
    if (prev.worktree) wt = { path: prev.worktree, branch: prev.branch, baseCommit: prev.base_commit, mainRoot: prev.project_root, includedUncommitted: 0 };
    owned = !!prev.worktree_owned;
  } else if (req.worktreePath) {
    wt = useExistingWorktree({ cwd, wtPath: req.worktreePath });
    workDir = wt.path;
  } else if (req.worktree) {
    if (!config.worktree.enabled) throw new UserError("worktrees are disabled (worktree.enabled=false)");
    try {
      wt = createJobWorktree({ cwd, jobId, config, uncommitted: req.uncommitted });
    } catch (err) {
      throw new UserError(/** @type {Error} */ (err).message);
    }
    workDir = wt.path;
    owned = true;
  }

  if (mode === "write" && !repoRoot(workDir)) {
    warnings.push("not a git repository: no diff, worktree isolation or undo is available; changed files are detected by comparing the directory before and after. Run `git init` and commit first for full tracking");
  }

  // Never let two write jobs (or a write job and its resume) touch the same
  // checkout at the same time.
  const checkoutRoot = repoRoot(workDir) ?? workDir;
  const assertNoClash = () => {
    if (mode !== "write") return;
    const clash = listJobs().find((j) => ACTIVE.has(j.status) && j.permission_mode === "write" && (j.checkout_root ?? j.working_directory) === checkoutRoot);
    if (clash) throw new UserError(`job ${clash.job_id} is already writing in ${checkoutRoot}. Wait for it, cancel it, or use --worktree for parallel work.`);
    for (const j of listJobs()) {
      if (j.permission_mode !== "write" || (j.checkout_root ?? j.working_directory) !== checkoutRoot) continue;
      const alive = (j.unattributed_processes ?? []).filter(sameIdentity);
      if (alive.length) throw new UserError(`process ${alive.map((p) => p.pid).join(", ")} may be left over from the crashed job ${j.job_id} and could still be writing in ${checkoutRoot}. Check it and stop it yourself, or use --worktree.`);
    }
  };

  // ---- review context -----------------------------------------------------
  let gitContext = null;
  if (READ_ONLY_KINDS.has(req.kind) && !prev) {
    const ctx = collectReviewContext(workDir, { base: req.base });
    if (ctx.empty && !req.task.trim()) throw new UserError(`nothing to review: ${ctx.description} is empty. Describe what to review or pass --base <ref>.`);
    if (!ctx.empty) gitContext = `Scope: ${ctx.description}\n\n${ctx.text}`;
  }

  const listify = (v) => (v === undefined || v === null ? undefined : Array.isArray(v) ? v : [v]);
  const envelope = {
    jobId,
    kind: req.kind,
    task: req.task || (READ_ONLY_KINDS.has(req.kind) ? "Review the changes below." : ""),
    projectRoot: wt?.mainRoot ?? root,
    workDir,
    worktree: !!wt,
    branch: wt?.branch ?? currentBranch(workDir),
    mode,
    model,
    scope,
    codingStandards: req.codingStandards,
    architectureConstraints: req.architectureConstraints,
    acceptanceCriteria: listify(req.acceptanceCriteria),
    testRequirements: listify(req.testRequirements),
    gitContext,
  };
  if (!envelope.task.trim()) throw new UserError("missing task description");
  const prompt = req.answer ? buildAnswerPrompt({ prevId: prev.job_id, jobId, question, answer: envelope.task }) : prev ? `# Follow-up for job ${prev.job_id} (resumed as ${jobId})\n\n${envelope.task}\n\nEnd with the same final report format as before.` : buildTaskPrompt(envelope);

  // Check and reservation happen under one lock, so two launchers cannot both pass.
  const job = await withStoreLock(() => {
    assertNoClash();
    if (req.answer && listJobs().some((j) => j.resume_of === prev.job_id)) throw new UserError(`job ${prev.job_id} was already continued`);
    return createJob({
    job_id: jobId,
    kind: req.kind,
    project_id: projectId,
    project_root: envelope.projectRoot,
    parent_session_id: req.parentSessionId ?? null,
    agent_session_id: prev?.agent_session_id ?? randomUUID(),
    resume_of: prev?.job_id ?? null,
    resume_session: !!prev,
    help_round: req.answer ? (prev.help_round ?? 0) + 1 : 0, // a resume by the user starts over
    model,
    task: envelope.task.slice(0, 4000),
    working_directory: workDir,
    checkout_root: checkoutRoot,
    worktree: wt?.path ?? null,
    worktree_owned: owned,
    branch: envelope.branch,
    base_commit: wt?.baseCommit ?? headCommit(workDir),
    included_uncommitted: wt?.includedUncommitted ?? 0,
    permission_mode: mode,
    out_dir: outDir,
    allowed_domains: domains,
    web_login: webLogin,
    scope,
    runtime: provider.name,
    timeout_seconds: req.timeoutSeconds ?? config.runtime.timeoutSeconds,
    max_turns: req.maxTurns ?? config.runtime.maxTurns,
    effort: effortFor(req.kind, req.effort ?? requestedEffort ?? config.runtime.effort),
    effort_requested: requestedEffort,
    // A research answer is the result itself; a one-line summary would lose it.
    return_mode: req.returnMode ?? prev?.return_mode ?? (web && config.results.returnMode === "summary" ? "full" : config.results.returnMode),
    warnings,
    });
  });
  writeJobFile(jobId, "prompt.md", prompt);
  return job;
}

const COMPANION = fileURLToPath(new URL("../../scripts/qwen-companion.mjs", import.meta.url));

/** Start the detached worker. It survives the Claude Code turn/session. */
export function spawnWorker(jobId) {
  const logFd = fs.openSync(path.join(jobDir(jobId), "worker.log"), "a", 0o600);
  const child = spawn(process.execPath, [COMPANION, "_worker", jobId], {
    detached: true, // own process group -> cancellation can signal the whole tree
    stdio: ["ignore", logFd, logFd],
    cwd: "/",
    env: process.env,
  });
  child.unref();
  fs.closeSync(logFd);
  return child.pid;
}
