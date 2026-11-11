#!/usr/bin/env node
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { artifactPath, slugForPlan } from "./runtime-paths.mjs";

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(reason, extra = {}) {
  emit({ ok: false, reason, ...extra });
  process.exit(2);
}

function severityCounts(findings) {
  const counts = { critical: 0, major: 0, minor: 0, nit: 0 };
  for (const finding of Array.isArray(findings) ? findings : []) {
    if (Object.hasOwn(counts, finding.severity)) counts[finding.severity]++;
  }
  return counts;
}

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch (error) {
    fail("stdin_not_json", { error: String(error) });
  }
  if (!input.plan_path || typeof input.plan_path !== "string") fail("missing_plan_path");
  const iter = Number(input.iter);
  if (!Number.isInteger(iter) || iter < 1) fail("missing_iter");
  const runId = typeof input.run_id === "string" && input.run_id ? input.run_id : "legacy";
  const attempt = Number.isInteger(input.attempt) && input.attempt > 0 ? input.attempt : 1;
  const kind = input.iteration_kind || "normal";
  const response = input.response || {};
  const ledgerPath = artifactPath(input.plan_path, "ledger.json");
  let ledger = { slug: slugForPlan(input.plan_path), iterations: [] };
  if (existsSync(ledgerPath)) {
    try {
      ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
    } catch (error) {
      fail("ledger_invalid_json", { path: ledgerPath, error: String(error) });
    }
  }
  if (!Array.isArray(ledger.iterations)) fail("ledger_invalid_shape", { path: ledgerPath });
  if (ledger.iterations.some((entry) => (entry.run_id || "legacy") === runId && entry.iter === iter && entry.iteration_kind === kind && (entry.attempt || 1) === attempt)) {
    emit({ ok: true, ledger_path: ledgerPath, already_recorded: true, iterations: ledger.iterations.length });
    return;
  }
  delete ledger.final_status;
  const findings = Array.isArray(response.findings) ? response.findings : [];
  ledger.iterations.push({
    run_id: runId,
    iter,
    attempt,
    iteration_kind: kind,
    verdict: input.verdict || response.verdict,
    reviewer: response.reviewer || input.reviewer || null,
    reviewer_seconds: response.reviewer_seconds ?? response.codex_seconds ?? null,
    session_id: response.session_id || null,
    fallback_to_fresh: response.fallback_to_fresh === true,
    findings_count: findings.length,
    severity_counts: severityCounts(findings),
    entries: Array.isArray(input.entries) ? input.entries : [],
  });
  if (input.final_status) ledger.final_status = input.final_status;
  const temp = `${ledgerPath}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
  try {
    writeFileSync(temp, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
    renameSync(temp, ledgerPath);
  } catch (error) {
    fail("ledger_write_failed", { path: ledgerPath, error: String(error) });
  }
  emit({ ok: true, ledger_path: ledgerPath, already_recorded: false, iterations: ledger.iterations.length, run_id: runId, attempt });
}

main();
