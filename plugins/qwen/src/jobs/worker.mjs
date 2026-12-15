// @ts-check
// Detached worker: waits for a concurrency slot, runs the agent runtime,
// gathers verifiable results and finalises the job record.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadEffectiveConfig, checkGatewayUrl } from "../config/config.mjs";
import { getApiKey } from "../credentials/credentials.mjs";
import { assertTlsVerificationEnabled } from "../gateway/client.mjs";
import { getProvider } from "../runtime/index.mjs";
import { runtimeConfigDir } from "../runtime/providers/claude-code.mjs";
import { buildProfile } from "../permissions/profiles.mjs";
import { systemGuard, parseReport } from "../prompts/builder.mjs";
import { buildResult, scopeViolations } from "../results/result.mjs";
import { snapshot, changedBetween, diffAgainst, diffStat, git, statusEntries, repoRoot, headOrEmptyTree } from "../git/git.mjs";
import { commitJobChanges, mergeAdvice } from "../worktree/worktree.mjs";
import { deliver, readSources } from "../web/deliver.mjs";
import { closeLogin } from "../web/login-browser.mjs";
import { SOURCES_FILE } from "../web/download.mjs";
import { qwenHome } from "../utils/fs.mjs";
import { snapshotDir, changedFiles } from "../utils/dir-snapshot.mjs";
import { processIdentity } from "./process.mjs";
import { READ_ONLY_KINDS } from "./launcher.mjs";
import { readJob, updateJob, appendEvent, writeJobFile, readJobFile, tryAcquireSlot, nowIso, TERMINAL, pruneHistory } from "./store.mjs";

export async function runWorker(jobId) {
  const me = processIdentity(process.pid);
  let job = await updateJob(jobId, { worker: me ? { pid: process.pid, started: me.started, marker: jobId } : null });
  const ac = new AbortController();
  let cancelRequested = false;
  const onSignal = () => {
    cancelRequested = true;
    ac.abort();
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  process.on("SIGHUP", () => {}); // detached: ignore terminal hangups

  const { config } = loadEffectiveConfig(job.project_root);

  // ---- queue ---------------------------------------------------------------
  appendEvent(jobId, { type: "queued", max_concurrent: config.runtime.maxConcurrentJobs });
  for (;;) {
    if (cancelRequested) return finalize(jobId, { status: "cancelled", failure: "cancelled while queued" });
    const current = readJob(jobId);
    if (TERMINAL.has(current.status)) return; // cancelled by /qwen:cancel while queued
    if (await tryAcquireSlot(jobId, config.runtime.maxConcurrentJobs)) break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  job = readJob(jobId);
  appendEvent(jobId, { type: "started" });

  // ---- run -----------------------------------------------------------------
  let outcome = null;
  let failure = null;
  const warnings = [...(job.warnings ?? [])];
  const workDir = job.working_directory;
  const web = job.permission_mode === "web";
  const sourcesBefore = web ? readSources(workDir).length : 0;
  let downloads = null;
  const domains = job.allowed_domains ?? [];
  let npmCache;
  const checkout = web ? null : repoRoot(workDir); // git paths are relative to this, not to workDir
  let before = { head: null, files: {} };
  /** @type {ReturnType<typeof snapshotDir> | null} */
  let dirBefore = null;
  let verifiable = !!checkout;
  let filesSource = checkout ? "git" : "filesystem comparison";
  try {
    if (checkout) before = snapshot(checkout);
    else dirBefore = snapshotDir(workDir);
    assertTlsVerificationEnabled();
    const cred = getApiKey(config);
    if (!cred.key) throw new Error(`no gateway API key (${cred.source}: ${cred.error})`);
    const provider = getProvider(job.runtime);
    const det = provider.detect(config);
    if (!det.available) throw new Error(`runtime unavailable: ${det.error}`);
    if (domains.length) npmCache = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "qwen-npm-")));
    const profile = buildProfile(job.permission_mode, { config, scope: job.scope, workDir, stateDir: qwenHome(), domains, npmCache, webTools: job.kind === "download" ? ["fetch_page", "download", "process_file"] : ["fetch_page"], loginDir: job.web_login?.dir });
    appendEvent(jobId, { type: "profile", description: profile.description });
    outcome = await provider.run({
      binary: det.path,
      config,
      jobId,
      model: job.model,
      baseUrl: checkGatewayUrl(config.gateway.baseUrl, config.gateway.allowHttpLoopback),
      apiKey: cred.key,
      configDir: runtimeConfigDir(),
      workDir,
      profile,
      prompt: readJobFile(jobId, "prompt.md") ?? job.task,
      appendSystemPrompt: systemGuard({ mode: job.permission_mode, scope: job.scope, workDir, allowedCommands: profile.bashCommands ?? [], localServer: !!profile.localServer, domains, download: job.kind === "download", login: job.web_login?.site, canAsk: !READ_ONLY_KINDS.has(job.kind) }),
      effort: job.effort,
      maxTurns: job.max_turns,
      timeoutMs: job.timeout_seconds * 1000,
      sessionId: job.resume_session ? null : job.agent_session_id,
      resumeSessionId: job.resume_session ? job.agent_session_id : null,
      signal: ac.signal,
      onEvent: (e) => appendEvent(jobId, e),
      onStderr: (s) => {
        if (!/unrecognized_model/.test(s)) appendEvent(jobId, { type: "stderr", text: s.slice(0, 1000) });
      },
    });
    failure = provider.describeFailure(outcome);
    if (outcome.sessionId && outcome.sessionId !== job.agent_session_id) await updateJob(jobId, { agent_session_id: outcome.sessionId });
  } catch (err) {
    failure = /** @type {Error} */ (err).message;
  }
  if (job.web_login?.single) await closeLogin(job.web_login.dir).catch(() => {});
  if (npmCache) fs.rmSync(npmCache, { recursive: true, force: true });

  // ---- facts from git (not from the model) --------------------------------
  let filesChanged = [];
  let stat = [];
  let gitInfo = { branch: job.branch, worktree: job.worktree, base_commit: job.base_commit, commit: null, merge: null };
  let scopePrefix = "";
  try {
    if (checkout) {
      filesChanged = changedBetween(checkout, before, snapshot(checkout));
      scopePrefix = path.relative(checkout, workDir);
      if (job.worktree && job.base_commit) {
        // In a dedicated worktree everything since the base belongs to the job.
        const names = new Set([
          ...git(checkout, ["diff", "--name-only", "-z", job.base_commit]).stdout.split("\0").filter(Boolean),
          ...statusEntries(checkout).map((e) => e.path),
        ]);
        filesChanged = [...names].sort();
        writeJobFile(jobId, "diff.patch", diffAgainst(checkout, job.base_commit));
        stat = diffStat(checkout, job.base_commit);
      } else if (filesChanged.length) {
        const base = headOrEmptyTree(checkout);
        const changed = new Set(filesChanged);
        let patch = git(checkout, ["diff", "--no-color", base, "--", ...filesChanged.map((f) => `:(literal)${f}`)]).stdout;
        for (const e of statusEntries(checkout)) {
          if (e.code === "??" && changed.has(e.path)) patch += git(checkout, ["diff", "--no-color", "--no-index", "--", "/dev/null", e.path]).stdout;
        }
        writeJobFile(jobId, "diff.patch", patch);
        stat = diffStat(checkout, base).filter((s) => changed.has(s.path));
        warnings.push("changes were made in place in your working tree (not in a worktree); they are uncommitted");
      }
    } else if (dirBefore) {
      const after = snapshotDir(workDir);
      const touched = (outcome?.filesTouched ?? []).map((f) => path.relative(workDir, path.resolve(workDir, f)));
      verifiable = dirBefore.complete && after.complete;
      if (verifiable) {
        // Skipped directories are not compared, but known edits there still count.
        const skipped = [...new Set([...dirBefore.skipped, ...after.skipped])];
        const inSkipped = touched.filter((f) => skipped.some((d) => f.startsWith(`${d}/`)));
        filesChanged = [...new Set([...changedFiles(dirBefore.files, after.files), ...inSkipped])].sort();
        if (skipped.length) filesSource += `, not covering ${[...new Set(skipped.map((d) => path.basename(d)))].join(", ")}`;
      } else {
        // Too many files to compare: at least report what the edit tools did.
        filesSource = "tool events";
        filesChanged = touched.sort();
        warnings.push("the directory is too large or partly unreadable, so it could not be compared; only files written by the edit tools are listed and changes made by commands may be missing");
      }
    }
  } catch (err) {
    verifiable = false;
    warnings.push(`could not collect git facts, the file list may be incomplete: ${/** @type {Error} */ (err).message}`);
  }

  if (job.kind === "download") {
    const rows = readSources(workDir).slice(sourcesBefore);
    const saved = rows.filter((r) => !r.error);
    filesChanged = saved.map((r) => r.file);
    filesSource = "download log";
    verifiable = true;
    downloads = { folder: job.out_dir, files: saved.map(({ error, ...r }) => ({ ...r, path: path.join(workDir, r.file) })), failed: rows.filter((r) => r.error).map((r) => ({ url: r.url, error: r.error })) };
    if (saved.length) {
      try {
        const placed = deliver(workDir, [...filesChanged, SOURCES_FILE], job.out_dir);
        downloads.files.forEach((f, i) => (f.path = placed[i].path ?? f.path));
        const lost = placed.filter((p) => p.error);
        if (lost.length) warnings.push(`${lost.length} file(s) could not be copied to ${job.out_dir} and are still in ${workDir}: ${lost.slice(0, 5).map((p) => `${p.name} (${p.error})`).join("; ")}`);
      } catch (err) {
        downloads.folder = workDir;
        warnings.push(`the files could not be copied to ${job.out_dir} (${/** @type {Error} */ (err).message}); they are in ${workDir}`);
      }
    }
  }

  if (job.permission_mode === "write" && !failure) {
    const violations = scopeViolations(filesChanged, job.scope ?? [], scopePrefix);
    if (violations.length) failure = `files outside the allowed scope (or protected configuration) were changed: ${violations.join(", ")}`;
  }

  // Reviews end with a verdict; everything else may stop with a question.
  const asks = !failure && !READ_ONLY_KINDS.has(job.kind) && !!parseReport(outcome?.finalText).help;

  if (job.permission_mode === "write" && !failure && !asks && verifiable && !filesChanged.length) {
    warnings.push("the job had write access but changed no files; check that this is what you expected");
  }

  let status = "completed";
  if (outcome?.terminated === "cancelled" || cancelRequested) status = "cancelled";
  else if (outcome?.terminated === "timeout") status = "timed_out";
  else if (failure) status = "failed";
  else if (asks) status = "needs_help";

  if (job.worktree && job.permission_mode === "write" && filesChanged.length) {
    if (job.worktree_owned && verifiable && config.worktree.autoCommit && status === "completed") {
      const c = commitJobChanges({ wtPath: workDir, jobId, message: job.task, expectedBranch: job.branch });
      gitInfo.commit = c.commit;
      if (!c.commit && c.reason !== "no changes") warnings.push(`auto-commit skipped: ${c.reason}`);
    } else {
      warnings.push("changes left uncommitted in the worktree (job did not complete, autoCommit is off, or the worktree was not created by the plugin)");
    }
    try {
      if (gitInfo.commit) gitInfo.merge = mergeAdvice({ mainRoot: job.project_root, branch: job.branch, baseCommit: job.base_commit });
    } catch (err) {
      warnings.push(`merge analysis failed: ${/** @type {Error} */ (err).message}`);
    }
  }

  return finalize(jobId, { status, failure, outcome, filesChanged, stat, gitInfo, warnings, scopePrefix, verifiable, filesSource, downloads });
}

async function finalize(jobId, { status, failure = null, outcome = null, filesChanged = [], stat = [], gitInfo = null, warnings = [], scopePrefix = "", verifiable = true, filesSource = "git", downloads = null }) {
  const job = readJob(jobId);
  if (job.web_login?.single) await closeLogin(job.web_login.dir).catch(() => {});
  if (TERMINAL.has(job.status) && job.result) return job;
  const final = { ...job, status };
  const result = buildResult({ job: final, outcome, failure, filesChanged, diffStat: stat, gitInfo, warnings, scopePrefix, verifiable, filesSource, downloads });
  writeJobFile(jobId, "result.json", result);
  appendEvent(jobId, { type: "finished", status, error: failure });
  const updated = await updateJob(jobId, {
    status,
    finished_at: nowIso(),
    exit_code: outcome?.exitCode ?? null,
    error: failure,
    result: { summary: result.summary, files_changed: verifiable || result.files_changed.length ? result.files_changed.length : null, tests: result.tests.executed ? `${result.tests.passed ?? "?"} passed / ${result.tests.failed ?? "?"} failed` : "not run", warnings: result.warnings.length, commit: result.git?.commit ?? null },
  });
  try {
    pruneHistory();
  } catch {}
  return updated;
}

export const _internal = { finalize };
