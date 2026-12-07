#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configHome } from "./runtime-paths.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value === "--json") args.json = true;
    else if (value === "--host") args.host = argv[++i];
    else if (value === "--reviewer") args.reviewer = argv[++i];
    else if (value === "--help" || value === "-h") args.help = true;
    else {
      process.stderr.write(`Unknown flag: ${value}\n`);
      process.exit(2);
    }
  }
  return args;
}

function run(script, args, { input, env } = {}) {
  const result = spawnSync(process.execPath, [path.join(SCRIPT_DIR, script), ...args], {
    input,
    encoding: "utf8",
    env: { ...process.env, ...env },
    windowsHide: true,
  });
  let parsed = null;
  try {
    const lines = (result.stdout || "").trim().split(/\r?\n/).filter(Boolean);
    parsed = lines.length ? JSON.parse(lines.at(-1)) : null;
  } catch {
    parsed = null;
  }
  return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "", parsed };
}

function check(name, fn) {
  try {
    return { name, ok: true, ...fn() };
  } catch (error) {
    return { name, ok: false, detail: String(error.message || error) };
  }
}

function assert(condition, detail) {
  if (!condition) throw new Error(detail);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write("Usage: doctor.mjs [--host <codex|opencode|agy>] [--reviewer <codex|opencode|agy>] [--json]\n");
    return;
  }
  if (!["codex", "opencode", "agy"].includes(args.host)) {
    process.stderr.write("--host must be codex, opencode or agy\n");
    process.exitCode = 2;
    return;
  }
  const selectedArgs = args.reviewer ? ["--reviewer", args.reviewer] : [];
  const temp = realpathSync(mkdtempSync(path.join(tmpdir(), "plan-tango-doctor-")));
  const tempHome = path.join(temp, "config");
  const plan = path.join(temp, "arbitrary plan.md");
  const checks = [];
  try {
    checks.push(check("reviewer_cli", () => {
      const result = run("run-review.mjs", ["--probe-all", "--host", args.host, "--directory", temp]);
      assert(result.status === 0 && result.parsed?.ok, "Reviewer probe failed");
      const unavailable = result.parsed.reviewers.filter((item) => !item.ready && item.reviewer === args.reviewer);
      return {
        detail: result.parsed.reviewers.map((item) => `${item.reviewer}=${item.version || "unavailable"}${item.reason ? " (" + item.reason + ")" : ""}`).join(", "),
        ...(unavailable.length ? { ok: false, detail: `Unavailable reviewers: ${unavailable.map((item) => `${item.reviewer}: ${item.message || item.error || item.reason}`).join("; ")}` } : {}),
      };
    }));

    checks.push(check("current_config", () => {
      const result = run("load-config.mjs", ["--merge", "--host", args.host, ...selectedArgs, "--cli", "{}"]);
      assert(result.status === 0 && result.parsed?.merged, result.parsed?.detail || result.stderr || "Current config rejected");
      return { detail: `${args.host} → ${result.parsed.reviewer || "choose reviewer"}; config root ${result.parsed.paths.root}; model and quota not_checked` };
    }));

    checks.push(check("config_precedence", () => {
      mkdirSync(path.join(tempHome, "hosts"), { recursive: true });
      mkdirSync(path.join(tempHome, "reviewers"), { recursive: true });
      writeFileSync(path.join(tempHome, "config.json"), JSON.stringify({ max_iter: 5 }));
      writeFileSync(path.join(tempHome, "reviewers", "codex.json"), JSON.stringify({ effort: "low" }));
      writeFileSync(path.join(tempHome, "hosts", "agy.json"), JSON.stringify({ max_iter: 4, reviewers: { codex: { effort: "medium" } } }));
      const env = { PLAN_TANGO_HOME: tempHome };
      const layered = run("load-config.mjs", ["--merge", "--host", "agy", "--reviewer", "codex", "--cli", "{}"], { env });
      assert(layered.parsed?.merged.max_iter === 4, "Host config did not override shared config");
      assert(layered.parsed?.merged.effort === "medium", "Host reviewer override did not win");
      const cli = run("load-config.mjs", ["--merge", "--host", "agy", "--reviewer", "codex", "--cli", '{"max_iter":3,"effort":"high"}'], { env });
      assert(cli.parsed?.merged.max_iter === 3 && cli.parsed?.merged.effort === "high", "CLI did not override configs");
      const invalidHome = path.join(temp, "invalid-config-home");
      const candidate = path.join(temp, "invalid-host.json");
      writeFileSync(candidate, JSON.stringify({ default_reviewer: "kimi", reviewers: { agy: { thread_mode: "bogus" } } }));
      const invalid = run("write-config.mjs", ["--file", candidate, "--scope", "host", "--host", "codex"], { env: { PLAN_TANGO_HOME: invalidHome } });
      assert(invalid.status === 2 && invalid.parsed?.error === "invalid_value", "Writer accepted an invalid non-selected reviewer override");
      assert(!existsSync(path.join(invalidHome, "hosts", "codex.json")), "Invalid host config reached the live target");
      return { detail: "config precedence and full nested reviewer validation" };
    }));

    checks.push(check("plan_and_artifacts", () => {
      const env = { PLAN_TANGO_HOME: tempHome };
      const invoke = (script, args, options) => run(script, args, { ...options, env });
      writeFileSync(plan, "# Doctor plan\n\nThis disposable plan validates arbitrary Markdown paths and artifact placement. It contains enough text to pass the minimum plan-size check. Additional detail makes the fixture representative of a real implementation plan with explicit verification and cleanup steps.\n");
      const validation = invoke("plan-paths.mjs", ["--validate", plan]);
      assert(validation.parsed?.ok && validation.parsed.plan_path === plan, `Arbitrary plan rejected: ${validation.stdout}`);
      const slug = validation.parsed.slug;
      const collisionA = path.join(temp, "a b.md");
      const collisionB = path.join(temp, "a-b.md");
      const cyrillicPlan = path.join(temp, "план.md");
      for (const candidate of [collisionA, collisionB, cyrillicPlan]) writeFileSync(candidate, readFileSync(plan));
      const distinctSlugs = [collisionA, collisionB, cyrillicPlan].map((candidate) => run("plan-paths.mjs", ["--validate", candidate]).parsed?.slug);
      assert(new Set(distinctSlugs).size === 3 && !distinctSlugs.includes(null), "Plan artifact identities collide");
      const workspace = invoke("workspace.mjs", ["ensure", "--slug", slug, "--plan", plan]);
      assert(workspace.parsed?.ok && workspace.parsed.path.startsWith(path.join(tempHome, "runs") + path.sep), "Workspace is outside expected private runtime");
      const lock = invoke("lock.mjs", ["acquire", "--slug", slug, "--plan", plan]);
      assert(lock.parsed?.ok && lock.parsed.lock_path.startsWith(path.join(tempHome, "runs") + path.sep), "Lock acquire failed");
      const statePath = path.join(path.dirname(lock.parsed.lock_path), "state.json");
      writeFileSync(statePath, JSON.stringify({ iter: 0, findings_history: [], last_known_plan_hash: validation.parsed.ok ? invoke("plan-paths.mjs", ["--hash", plan]).parsed.hash : null }));
      const payload = JSON.stringify({ state_path: statePath, iter: 1, plan_path: plan, finding_hashes: ["one"], reviewer_session_id: "session-test", lock: { slug, session_id: lock.parsed.session_id } });
      const committed = invoke("commit-iter.mjs", [], { input: payload });
      assert(committed.parsed?.ok && committed.parsed.reviewer_session_id === "session-test", `Commit failed: ${committed.stdout}`);
      const repeated = invoke("commit-iter.mjs", [], { input: payload });
      assert(repeated.parsed?.reason === "iter_already_committed", "Commit is not idempotent");
      const snapshot = invoke("snapshot.mjs", ["--plan", plan, "--iter", "1"]);
      assert(snapshot.parsed?.ok && existsSync(snapshot.parsed.snapshot), "Snapshot failed");
      const ledgerInput = JSON.stringify({ plan_path: plan, run_id: "run-one", iter: 1, attempt: 1, response: { verdict: "ALLOW", reviewer: "agy", session_id: "session-test", findings: [] }, entries: [], final_status: "converged" });
      const ledger = invoke("ledger.mjs", [], { input: ledgerInput });
      const ledgerAgain = invoke("ledger.mjs", [], { input: ledgerInput });
      assert(ledger.parsed?.ok && ledgerAgain.parsed?.already_recorded, "Ledger append is not idempotent");
      const newRun = JSON.parse(ledgerInput);
      newRun.run_id = "run-two";
      newRun.response.verdict = "BLOCK";
      newRun.response.findings = [{ severity: "major" }];
      delete newRun.final_status;
      const newRunResult = invoke("ledger.mjs", [], { input: JSON.stringify(newRun) });
      assert(newRunResult.parsed?.ok && !newRunResult.parsed.already_recorded, "Ledger drops a new run at the same iteration");
      const savedLedger = JSON.parse(readFileSync(ledger.parsed.ledger_path, "utf8"));
      assert(savedLedger.iterations.length === 2 && !savedLedger.final_status, "Ledger retains stale final status across runs");
      const retry = JSON.parse(ledgerInput);
      retry.run_id = "run-three";
      retry.response.verdict = "ERROR";
      retry.final_status = "error";
      invoke("ledger.mjs", [], { input: JSON.stringify(retry) });
      retry.attempt = 2;
      retry.response.verdict = "ALLOW";
      delete retry.final_status;
      invoke("ledger.mjs", [], { input: JSON.stringify(retry) });
      const retriedLedger = JSON.parse(readFileSync(ledger.parsed.ledger_path, "utf8"));
      assert(retriedLedger.iterations.length === 4 && !retriedLedger.final_status, "Ledger retains stale final status across same-run attempts");
      const released = invoke("lock.mjs", ["release", "--slug", slug, "--plan", plan, "--session", lock.parsed.session_id]);
      assert(released.parsed?.ok, "Lock release failed");
      const cleaned = invoke("workspace.mjs", ["cleanup", "--slug", slug, "--plan", plan]);
      assert(cleaned.parsed?.ok && !existsSync(workspace.parsed.path), "Workspace cleanup failed");
      return { detail: "arbitrary path, workspace, lock, snapshot, commit and idempotency" };
    }));

    checks.push(check("verdict_parser", () => {
      const allow = run("parse-verdict.mjs", ["--from-text"], { input: "ALLOW: Ready.\n" });
      const block = run("parse-verdict.mjs", ["--from-text"], { input: "BLOCK: Fix one issue.\n\n1. [SEVERITY: major] Missing verification\n   File/section: Steps\n   Problem: The step is absent.\n   Suggested fix: Add the verification step.\n" });
      assert(allow.parsed?.verdict === "ALLOW" && block.parsed?.findings?.[0]?.severity === "major", "Verdict fixture parsing failed");
      return { detail: "ALLOW and structured major BLOCK" };
    }));

    checks.push(check("stop_conditions", () => {
      const polish = run("evaluate-stop.mjs", [], { input: JSON.stringify({ verdict: "BLOCK", findings: [{ severity: "minor" }], classified: [{ severity: "minor", hash: "p", classification: "auto" }], settings: { severity_aware: true, max_iter: 6 }, current_iter: 1, history: [] }) });
      const stuck = run("evaluate-stop.mjs", [], { input: JSON.stringify({ verdict: "BLOCK", findings: [{ severity: "major" }], classified: [{ severity: "major", hash: "s", classification: "auto" }], settings: { severity_aware: true, max_iter: 6 }, current_iter: 2, history: [["s"]] }) });
      assert(polish.parsed?.status === "converged-with-polish" && stuck.parsed?.status === "stuck", "Stop conditions diverged");
      return { detail: "polish-only and stuck detection" };
    }));

    checks.push(check("reviewer_error_paths", () => {
      for (const reviewer of ["codex", "opencode", "agy"]) {
        const result = run("run-review.mjs", ["--reviewer", reviewer]);
        assert(result.parsed?.verdict === "ERROR" && result.parsed?.reason === "params_missing", `${reviewer} missing-params path failed`);
      }
      return { detail: "all reviewer wrappers return structured errors" };
    }));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }

  const failed = checks.filter((item) => !item.ok);
  const overall = failed.length ? "FAIL" : "PASS";
  if (args.json) process.stdout.write(`${JSON.stringify({ overall, checks, config_root: configHome() })}\n`);
  else {
    process.stdout.write(`plan-tango doctor — ${overall}\n`);
    for (const item of checks) process.stdout.write(`  [${item.ok ? "OK" : "FAIL"}] ${item.name}: ${item.detail}\n`);
  }
  process.exit(failed.length ? 1 : 0);
}

main();
