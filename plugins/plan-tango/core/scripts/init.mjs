#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, renameSync, existsSync, copyFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { artifactPath, previousArtifactPath, legacyArtifactPath, expandHome, workspacePath } from "./runtime-paths.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function failNoLock(reason, error) {
  emit({ ok: false, abort_reason: reason, error, lock_acquired: false });
  process.exit(0);
}

function failAfterLock(reason, error, lockState) {
  emit({
    ok: false,
    abort_reason: reason,
    error,
    lock_acquired: lockState.acquired,
    lock_session_id: lockState.acquired ? lockState.sessionId : undefined,
    slug: lockState.acquired ? lockState.slug : undefined,
    plan_path: lockState.acquired ? lockState.planPath : undefined,
  });
  process.exit(0);
}

function parseArgs(argv) {
  const args = { resume: false, takeover: false };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (["--resume", "--takeover"].includes(value)) args[value.slice(2)] = true;
    else if (["--help", "-h"].includes(value)) args.help = true;
    else if (value.startsWith("--")) {
      const key = value.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) failNoLock("unknown_flag", `Missing value for ${value}`);
      if (key === "evidence") (args.evidence ||= []).push(next);
      else args[key] = next;
      i++;
    } else failNoLock("unknown_flag", `Unknown argument ${value}`);
  }
  return args;
}

function runHelper(scriptName, args) {
  const result = spawnSync(process.execPath, [path.join(SCRIPT_DIR, scriptName), ...args], {
    encoding: "utf8",
    windowsHide: true,
  });
  return { exitCode: result.status, stdout: result.stdout || "", stderr: result.stderr || "", spawnError: result.error };
}

function parseHelperJson(name, result) {
  if (result.spawnError) return { ok: false, _error: `Spawn failed for ${name}: ${result.spawnError}` };
  const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
  try {
    return JSON.parse(lines.at(-1) || "{}");
  } catch (error) {
    return { ok: false, _error: `${name}: invalid JSON output: ${error.message}`, raw_stdout: result.stdout.slice(0, 1024) };
  }
}

function shaFile(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function writeFileAtomic(filePath, content) {
  const temp = `${filePath}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
  writeFileSync(temp, content, "utf8");
  renameSync(temp, filePath);
}

function planFileRefReport(planPath, repoRoot, cap = 50) {
  let text;
  try {
    text = readFileSync(planPath, "utf8");
  } catch {
    return { plan_file_refs_total: 0, plan_file_refs_missing: [], plan_file_refs_missing_fraction: 0 };
  }
  const referencePattern = /^(?:\.\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]+$/;
  const refs = [];
  const seen = new Set();
  for (const raw of text.split(/[\s`'"()\[\]{}<>,]+/)) {
    const token = raw.replace(/[:#].*$/, "").replace(/[.,;:]+$/, "").replace(/^\.\//, "");
    if (!token || seen.has(token) || token.includes("://") || /^[A-Za-z]:/.test(token) || token.startsWith("/") || !referencePattern.test(token)) continue;
    seen.add(token);
    refs.push(token);
    if (refs.length >= cap) break;
  }
  const missing = refs.filter((ref) => !existsSync(path.resolve(repoRoot, ref)));
  return {
    plan_file_refs_total: refs.length,
    plan_file_refs_missing: missing,
    plan_file_refs_missing_fraction: refs.length ? missing.length / refs.length : 0,
  };
}

function listPlans(planDirs) {
  const args = ["--list-recent", "100000"];
  for (const dir of planDirs) args.push("--root", dir);
  const result = parseHelperJson("plan-paths.mjs --list-recent", runHelper("plan-paths.mjs", args));
  return result.ok ? result.recent : [];
}

function resolvePlanPath({ planArg, activePlan, isResume, planDirs, repoRoot }) {
  if (planArg) {
    const expanded = expandHome(planArg);
    if (path.isAbsolute(expanded)) return expanded;
    const local = path.resolve(repoRoot, expanded);
    if (existsSync(local)) return local;
    const matches = listPlans(planDirs).filter((plan) =>
      plan.slug === planArg || path.basename(plan.plan_path) === planArg + ".md");
    if (matches.length > 1) failNoLock("ambiguous_plan", "Pass an explicit Markdown path");
    return matches[0]?.plan_path || local;
  }
  if (activePlan) return path.resolve(repoRoot, expandHome(activePlan));
  return null;
}

function normalize(value) {
  return value === undefined || value === null || value === "" || value === "null" ? null : value;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write("Usage: init.mjs --cli '<json>' [--host <h> --repo-root <path>] [--reviewer <id>] [--plan-arg <s>] [--active-plan <path>] [--resume] [--takeover]\n");
    return;
  }
  if (typeof args.cli !== "string") failNoLock("missing_cli", "--cli '<json>' is required");
  const host = normalize(args.host);
  if (!host) failNoLock("host_missing", "--host is required");
  const cfgResult = runHelper("load-config.mjs", [
    "--merge", "--cli", args.cli, "--host", host,
    ...(normalize(args.reviewer) ? ["--reviewer", args.reviewer] : []),
  ]);
  const cfg = parseHelperJson("load-config.mjs", cfgResult);
  if (cfgResult.exitCode !== 0 || cfg.error) failNoLock(cfg.error || "config_invalid", cfg.detail || cfg.error || cfg._error || "load-config failed");
  const reviewer = cfg.reviewer;

  const rootArg = args["repo-root"];
  if (typeof rootArg !== "string" || !path.isAbsolute(rootArg)) {
    failNoLock("repo_root_required", "Pass the confirmed absolute --repo-root");
  }
  const repoInfo = parseHelperJson("plan-paths.mjs --resolve-repo", runHelper("plan-paths.mjs", [
    "--resolve-repo", "--cwd", rootArg,
  ]));
  if (!repoInfo.ok) failNoLock("repo_unavailable", "Cannot resolve the confirmed checkout");
  const repoRoot = repoInfo.repo_root;
  const planPath = resolvePlanPath({
    planArg: normalize(args["plan-arg"]),
    activePlan: normalize(args["active-plan"]),
    isResume: args.resume,
    planDirs: cfg.plan_dirs, repoRoot,
  });
  if (!planPath) failNoLock(args.resume ? "resume_no_plan" : "no_plan_resolved", args.resume ? "Cannot --resume without an explicit or active plan." : "Could not resolve a plan path. Pass an explicit path or activate a host plan.");
  const validation = parseHelperJson("plan-paths.mjs --validate", runHelper("plan-paths.mjs", ["--validate", planPath]));
  if (!validation.ok) failNoLock("plan_invalid", `Plan validation failed: ${validation.reason || validation._error || "unknown"}`);
  const canonicalPlanPath = validation.plan_path;
  const slug = validation.slug;
  if (args.resume) {
    const saved = [artifactPath, previousArtifactPath, legacyArtifactPath]
      .map(resolve => resolve(canonicalPlanPath, "state.json")).find(existsSync);
    let savedReviewer;
    if (saved) {
      try {
        savedReviewer = JSON.parse(readFileSync(saved, "utf8")).reviewer;
      } catch (error) {
        failNoLock("state_invalid_json", "Cannot read saved state " + saved + ": " + error.message);
      }
    }
    if (savedReviewer === "kimi") {
      failNoLock("removed_reviewer", "The saved state uses Kimi. Start a new run with another reviewer. Saved state: " + saved);
    }
  }
  if (args.evidence && reviewer !== "agy") failNoLock("evidence_unsupported", "--evidence is for Antigravity review");
  if (!reviewer) failNoLock("reviewer_missing", "Select a reviewer before init");
  const pending = artifactPath(canonicalPlanPath, "pending.json");
  if (!args.resume && existsSync(pending)) failNoLock("pending_edit_requires_resume", "Resume and reconcile the pending plan edit first");

  // The probe runs in the confirmed checkout, so a reviewer that needs loopback or a
  // private server is refused here with its reason, before any lock or state exists.
  const probeResult = runHelper("run-review.mjs", ["--probe", "--host", host, "--reviewer", reviewer, "--directory", repoRoot]);
  const probe = parseHelperJson("run-review.mjs --probe", probeResult);
  if (probeResult.exitCode !== 0 || !probe.ok) {
    failNoLock("reviewer_cli_missing", `${reviewer} CLI is unavailable: ${probe.error || probe.message || probe._error || "probe failed"}`);
  }

  if (!probe.ready) failNoLock(probe.reason || "reviewer_unavailable", probe.message || "The selected reviewer is not qualified for this host");
  const relativeRuntime = path.relative(repoRoot, artifactPath(canonicalPlanPath, "state.json"));
  if (!relativeRuntime.startsWith(".." + path.sep) && !path.isAbsolute(relativeRuntime)) {
    failNoLock("runtime_inside_checkout", "PLAN_TANGO_HOME must put the runtime outside the checkout");
  }
  if ([previousArtifactPath, legacyArtifactPath].some((resolve) => existsSync(resolve(canonicalPlanPath, "lock")))) {
    failNoLock("legacy_lock_held", "Finish the previous Tango run before using the new runtime directory");
  }

  const recovery = normalize(args["recovery-session"]);
  if (recovery && !args.resume) failNoLock("recovery_requires_resume", "Use --resume with --recovery-session");
  const lockArgs = [recovery ? "resume-recovery" : "acquire", "--slug", slug, "--plan", canonicalPlanPath];
  if (recovery) lockArgs.push("--session", recovery);
  if (args.takeover) lockArgs.push("--takeover");
  const lockResult = runHelper("lock.mjs", lockArgs);
  const lock = parseHelperJson("lock.mjs acquire", lockResult);
  if (lockResult.exitCode !== 0 || !lock.ok) failNoLock(lock.reason || "lock_failed", lock.detail || lock._error || `Lock acquire failed: ${lock.reason || "unknown"}`);
  const lockState = { acquired: true, sessionId: lock.session_id, slug, planPath: canonicalPlanPath };

  function releaseLock() {
    const result = runHelper("lock.mjs", ["release", "--slug", slug, "--session", lock.session_id, "--plan", canonicalPlanPath]);
    const parsed = parseHelperJson("lock.mjs release", result);
    if (result.exitCode === 0 && parsed.ok) lockState.acquired = false;
    return !lockState.acquired;
  }

  const nextStatePath = artifactPath(canonicalPlanPath, "state.json");
  let statePath = nextStatePath;
  const planHash = shaFile(canonicalPlanPath);
  let state;
  let isResume = false;
  if (args.resume) {
    const legacyPaths = [previousArtifactPath, legacyArtifactPath];
    const legacyResolver = legacyPaths.find((resolve) => existsSync(resolve(canonicalPlanPath, "state.json")));
    const legacyStatePath = (legacyResolver || legacyArtifactPath)(canonicalPlanPath, "state.json");
    if (!existsSync(statePath) && existsSync(legacyStatePath)) statePath = legacyStatePath;
    if (!existsSync(statePath)) {
      releaseLock();
      failAfterLock("resume_no_state", `No state file at ${nextStatePath} or legacy path ${legacyStatePath}.`, lockState);
    }
    try {
      state = JSON.parse(readFileSync(statePath, "utf8"));
    } catch (error) {
      releaseLock();
      failAfterLock("state_invalid_json", `Cannot read state at ${statePath}: ${error}`, lockState);
    }
    const previousReviewer = state.reviewer || "codex";
    if (previousReviewer !== reviewer) {
      releaseLock();
      failAfterLock(previousReviewer === "kimi" ? "removed_reviewer" : "resume_reviewer_mismatch", `Run belongs to reviewer ${previousReviewer}, requested ${reviewer}. Start a new run to switch reviewers.`, lockState);
    }
    if (state.plan_path && path.resolve(state.plan_path) !== canonicalPlanPath) {
      releaseLock();
      failAfterLock("resume_plan_mismatch", `State belongs to ${state.plan_path}, not ${canonicalPlanPath}.`, lockState);
    }
    if ((state.host && state.host !== host) || (state.repo_root && path.resolve(state.repo_root) !== repoRoot)) {
      releaseLock();
      failAfterLock("resume_environment_mismatch", "The saved host and checkout must match", lockState);
    }
    let reconcilable = false;
    if (existsSync(pending)) {
      try {
        const edit = JSON.parse(readFileSync(pending, "utf8"));
        reconcilable = edit.run_id === state.run_id && edit.iter === state.iter + 1 &&
          edit.hash === state.last_known_plan_hash;
      } catch {
        reconcilable = false;
      }
    }
    if (state.last_known_plan_hash !== planHash && !reconcilable) {
      releaseLock();
      failAfterLock("resume_hash_mismatch", "Plan changed outside plan-tango. Start a new run or restore the saved plan.", lockState);
    }
    if (args.evidence && JSON.stringify(args.evidence) !== JSON.stringify(state.evidence || [])) {
      releaseLock();
      failAfterLock("resume_evidence_mismatch", "Use the original evidence or start a new run", lockState);
    }
    if ((state.reviewer_binary && state.reviewer_binary !== probe.command) ||
        (state.reviewer_version && state.reviewer_version !== probe.version)) {
      releaseLock();
      failAfterLock("resume_binary_mismatch", "The reviewer executable or version changed", lockState);
    }
    if (Object.entries(cfg.sources).some(([key, source]) => source === "cli" &&
        ["model", "effort", "thread_mode", "output_protocol"].includes(key) &&
        state.settings?.[key] !== cfg.merged[key])) {
      releaseLock();
      failAfterLock("resume_settings_mismatch", "Start a new run to change the reviewer route or protocol", lockState);
    }
    state.reviewer_binary ||= probe.command;
    state.reviewer_version ||= probe.version;
    state.reviewer = previousReviewer;
    state.reviewer_session_id = state.reviewer_session_id ?? state.codex_thread_id ?? null;
    state.host = state.host || host;
    state.plan_path = canonicalPlanPath;
    state.run_id = state.run_id || lock.run_id;
    state.schema_version = 2;
    if (statePath !== nextStatePath) {
      try {
        writeFileAtomic(nextStatePath, `${JSON.stringify(state, null, 2)}\n`);
        const legacyLedger = (legacyResolver || legacyArtifactPath)(canonicalPlanPath, "ledger.json");
        const nextLedger = artifactPath(canonicalPlanPath, "ledger.json");
        if (existsSync(legacyLedger) && !existsSync(nextLedger)) copyFileSync(legacyLedger, nextLedger);
        statePath = nextStatePath;
      } catch (error) {
        releaseLock();
        failAfterLock("state_write_failed", `Cannot migrate legacy state to ${nextStatePath}: ${error}`, lockState);
      }
    }
    isResume = true;
  } else {
    state = {
      schema_version: 2,
      run_id: lock.run_id,
      host,
      reviewer,
      plan_path: canonicalPlanPath,
      iter: 0,
      original_plan_hash: planHash,
      last_known_plan_hash: planHash,
      last_verdict: null,
      findings_history: [],
      settings: cfg.merged,
      settings_sources: cfg.sources || {},
      repo_root: repoRoot,
      reviewer_session_id: null,
      reviewer_version: probe.version,
      reviewer_binary: probe.command,
      evidence: args.evidence || [],
      polish_only_terminal: false,
      polish_advisory: [],
    };
    try {
      writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);
    } catch (error) {
      releaseLock();
      failAfterLock("state_write_failed", `Cannot write state to ${statePath}: ${error}`, lockState);
    }
  }

  const workspaceResult = runHelper("workspace.mjs", ["ensure", "--slug", slug, "--plan", canonicalPlanPath]);
  const workspace = parseHelperJson("workspace.mjs ensure", workspaceResult);
  if (workspaceResult.exitCode !== 0 || !workspace.ok) {
    releaseLock();
    failAfterLock("workspace_failed", workspace.reason || workspace._error || "Workspace ensure failed", lockState);
  }
  emit({
    ok: true,
    slug,
    host,
    reviewer,
    plan_path: canonicalPlanPath,
    repo_root: repoRoot,
    ...planFileRefReport(canonicalPlanPath, repoRoot),
    reviewer_version: probe.version,
    codex_version: reviewer === "codex" ? probe.version : null,
    settings: cfg.merged,
    settings_sources: cfg.sources || {},
    warnings: cfg.warnings || [],
    lock_acquired: true,
    pending_edit: existsSync(pending),
    lock_session_id: lock.session_id,
    lock_took_over_stale: lock.took_over_stale === true,
    state_path: statePath,
    state,
    is_resume: isResume,
    workspace_path: workspace.path || workspacePath(canonicalPlanPath),
  });
}

main();
