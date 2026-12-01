#!/usr/bin/env node
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function badInput(reason, extra = {}) {
  emit({ ok: false, reason, ...extra });
  process.exit(2);
}

function refuse(reason, extra = {}) {
  emit({ ok: false, reason, ...extra });
  process.exit(0);
}

function writeFileAtomic(filePath, content) {
  const temp = `${filePath}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
  writeFileSync(temp, content, "utf8");
  renameSync(temp, filePath);
}

function normalizeHashes(input) {
  const list = Array.isArray(input.finding_hashes) ? input.finding_hashes : Array.isArray(input.findings) ? input.findings : [];
  return [...new Set(list.map((item) => typeof item === "string" ? item : item?.hash).filter((hash) => typeof hash === "string" && hash))];
}

function refreshLock(lock, planHash, planPath) {
  if (!lock || typeof lock !== "object") return { ok: true, skipped: true };
  if (!lock.slug || !lock.session_id) return { ok: false, reason: "lock_missing_slug_or_session" };
  const args = ["refresh", "--slug", lock.slug, "--session", lock.session_id, "--plan", planPath];
  if (planHash) args.push("--plan-hash", planHash);
  const result = spawnSync(process.execPath, [path.join(SCRIPT_DIR, "lock.mjs"), ...args], {
    encoding: "utf8",
    windowsHide: true,
  });
  try {
    const lines = (result.stdout || "").trim().split(/\r?\n/).filter(Boolean);
    const parsed = lines.length ? JSON.parse(lines.at(-1)) : null;
    if (result.status === 0 && parsed?.ok) return { ok: true };
    return { ok: false, reason: parsed?.reason || "lock_refresh_error", detail: parsed || (result.stderr || "").slice(0, 512) };
  } catch {
    return { ok: false, reason: "lock_refresh_error", detail: (result.stderr || result.stdout || "").slice(0, 512) };
  }
}

function main() {
  let raw;
  try {
    raw = readFileSync(0, "utf8");
  } catch {
    raw = "";
  }
  if (!raw.trim()) badInput("stdin_empty");
  let input;
  try {
    input = JSON.parse(raw);
  } catch (error) {
    badInput("stdin_not_json", { error: String(error) });
  }
  if (!input.state_path || typeof input.state_path !== "string") badInput("missing_state_path");
  const iter = Number(input.iter);
  if (!Number.isInteger(iter) || iter < 1) badInput("missing_iter", { got: input.iter });
  if (!input.plan_path || typeof input.plan_path !== "string") badInput("missing_plan_path");
  if (!existsSync(input.state_path)) badInput("state_unreadable", { path: input.state_path });

  let state;
  try {
    state = JSON.parse(readFileSync(input.state_path, "utf8"));
  } catch (error) {
    badInput("state_invalid_json", { path: input.state_path, error: String(error) });
  }
  const completed = Number.isInteger(state.iter) ? state.iter : 0;
  if (iter === completed) refuse("iter_already_committed", { state_iter: completed, requested_iter: iter });
  if (iter !== completed + 1) {
    refuse("iter_out_of_sequence", { state_iter: completed, requested_iter: iter, expected_iter: completed + 1 });
  }
  if (!existsSync(input.plan_path)) badInput("plan_unreadable", { path: input.plan_path });

  let planHash;
  try {
    planHash = createHash("sha256").update(readFileSync(input.plan_path)).digest("hex");
  } catch (error) {
    badInput("plan_unreadable", { path: input.plan_path, error: String(error) });
  }
  const lockResult = refreshLock(input.lock, planHash, input.plan_path);
  if (!lockResult.ok) refuse("lock_refresh_failed", { detail: lockResult.reason, extra: lockResult.detail });

  const historyWindow = Number.isInteger(input.history_window) && input.history_window > 0 ? input.history_window : 3;
  if (!Array.isArray(state.findings_history)) state.findings_history = [];
  state.findings_history.push(normalizeHashes(input));
  while (state.findings_history.length > historyWindow) state.findings_history.shift();

  const previousThread = state.reviewer_session_id ?? state.codex_thread_id ?? null;
  const incomingValue = input.reviewer_session_id ?? input.codex_thread_id;
  const incomingThread = typeof incomingValue === "string" && incomingValue ? incomingValue : null;
  state.last_session_id = incomingThread || null;
  if (state.settings?.thread_mode === "fresh") {
    state.reviewer_session_id = null;
  } else {
    if (previousThread && incomingThread && previousThread !== incomingThread) {
      refuse("reviewer_session_mismatch");
    }
    state.reviewer_session_id = incomingThread || previousThread;
  }
  if (Object.hasOwn(state, "codex_thread_id")) state.codex_thread_id = state.reviewer_session_id ?? null;
  const threadChanged = (state.reviewer_session_id ?? null) !== previousThread;

  if (typeof input.verdict === "string") state.last_verdict = input.verdict;
  if (Array.isArray(input.polish_advisory)) {
    state.polish_advisory = input.polish_advisory;
    state.polish_only_terminal = input.polish_advisory.length > 0;
  }
  state.last_known_plan_hash = planHash;
  state.iter = iter;
  state.updated_at = new Date().toISOString();
  try {
    writeFileAtomic(input.state_path, `${JSON.stringify(state, null, 2)}\n`);
  } catch (error) {
    refuse("state_write_failed", { path: input.state_path, error: String(error) });
  }
  emit({
    ok: true,
    iter,
    last_known_plan_hash: planHash,
    findings_history_len: state.findings_history.length,
    reviewer_session_id: state.reviewer_session_id ?? null,
    reviewer_session_id_changed: threadChanged,
    codex_thread_id: state.reviewer_session_id ?? null,
    codex_thread_id_changed: threadChanged,
    lock_refreshed: lockResult.skipped ? null : true,
    updated_at: state.updated_at,
  });
}

main();
