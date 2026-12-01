#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { artifactPath, ensureRunDirectory } from "./runtime-paths.mjs";

function emit(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}

function refuse(reason, fields = {}) {
  throw Object.assign(new Error(reason), { reason, fields });
}

function readOptional(file) {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

function temporaryWrite(target, content, publish) {
  const temporary = target + "." + randomUUID();
  writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
  try {
    publish(temporary, target);
  } finally {
    if (readOptional(temporary) !== null) unlinkSync(temporary);
  }
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

function acquireGuard(guard) {
  const busy = () => refuse("lock_busy", { guard_path: guard });
  const publish = () => temporaryWrite(guard,
    JSON.stringify({ pid: process.pid, host: hostname(), nonce: randomUUID() }), linkSync);
  try {
    publish();
    return;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const previous = readOptional(guard);
  if (previous !== null) {
    let owner;
    try {
      owner = JSON.parse(previous);
    } catch {
      busy();
    }
    if (owner?.host !== hostname() || !Number.isSafeInteger(owner.pid) || owner.pid < 1 || processAlive(owner.pid)) busy();

    // Serialize removals of this generation. The reclaimer is itself a guard
    // so a crash during reclamation can be recovered by the same protocol.
    const reclaimer = guard + ".reclaim";
    acquireGuard(reclaimer);
    try {
      if (readOptional(guard) === previous) unlinkSync(guard);
    } finally {
      unlinkSync(reclaimer);
    }
  }
  try {
    publish();
  } catch (error) {
    if (error.code === "EEXIST") busy();
    throw error;
  }
}

function makeLock(plan, recovery) {
  const now = new Date().toISOString();
  return {
    version: 2, plan_path: plan, host: hostname(), run_id: randomUUID(),
    session_id: randomUUID(), created_at: now, updated_at: now,
    ...(recovery ? { recovery_mode: "confirmed_offline" } : {}),
  };
}

function operate(command, args, target, guard) {
  const previous = readOptional(target);
  const generation = previous === null ? null : createHash("sha256").update(previous).digest("hex");
  let lock;
  try {
    lock = previous === null ? null : JSON.parse(previous);
  } catch {
    refuse("lock_corrupt", { lock_path: target, generation });
  }
  if (command === "inspect") {
    const { session_id, ...payload } = lock || {};
    return { ok: true, present: Boolean(lock), lock_path: target, generation, payload,
      guard_path: guard, guard_present: readOptional(guard) !== null };
  }
  if (command === "acquire" && lock) refuse("lock_owner_unverified", { lock_path: target, generation, run_id: lock.run_id });
  if (command === "recover") {
    if (!lock || args["expected-run-id"] !== lock.run_id || args["expected-generation"] !== generation) refuse("lock_generation_mismatch");
    if (lock.host === hostname() && [lock.owner_pid, lock.stage_pid, ...(lock.jobs || [])].some(processAlive)) refuse("lock_owner_alive");
    if (args["confirm-offline"] !== true) refuse("lock_owner_unverified", { generation, run_id: lock.run_id });
    const archive = target + ".recovered-" + generation;
    const archived = readOptional(archive);
    if (archived === null) temporaryWrite(archive, previous, linkSync);
    else if (archived !== previous) refuse("lock_archive_conflict");
  }
  if (command === "acquire" || command === "recover") {
    const next = makeLock(args.plan, command === "recover");
    if (command === "recover") next.run_id = lock.run_id;
    temporaryWrite(target, JSON.stringify(next), command === "recover" ? renameSync : linkSync);
    return { ok: true, acquired: true, lock_path: target, session_id: next.session_id, run_id: next.run_id };
  }
  if (!lock && command === "release") return { ok: true, released: false };
  if (!lock) refuse("lock_missing");
  if (lock.session_id !== args.session) refuse("session_mismatch");
  if (command === "resume-recovery") {
    if (lock.recovery_mode !== "confirmed_offline") refuse("recovery_required");
    delete lock.recovery_mode;
  }
  if (command === "release") {
    if (lock.stage_pid && lock.stage_pid !== Number(args.pid)) refuse("stage_in_progress");
    unlinkSync(target);
    return { ok: true, released: true };
  }
  if (command === "stage-start") {
    if (lock.stage_pid) refuse("stage_in_progress");
    if (!Number.isSafeInteger(Number(args.pid)) || Number(args.pid) < 1) refuse("invalid_pid");
    lock.stage_pid = Number(args.pid);
  }
  if (command === "stage-end") {
    if (lock.stage_pid !== Number(args.pid)) refuse("stage_owner_mismatch");
    delete lock.stage_pid;
  }
  lock.updated_at = new Date().toISOString();
  if (args["plan-hash"]) lock.plan_hash_latest = args["plan-hash"];
  if (command === "job-start" || command === "job-end") {
    const pid = Number(args.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0) refuse("invalid_pid");
    const jobs = new Set(lock.jobs || []);
    if (command === "job-start") jobs.add(pid);
    else jobs.delete(pid);
    lock.jobs = [...jobs];
  }
  temporaryWrite(target, JSON.stringify(lock), renameSync);
  return { ok: true, refreshed: true, session_id: lock.session_id, run_id: lock.run_id };
}

function main([command, ...argv]) {
  const args = {};
  while (argv.length) {
    const option = argv.shift();
    if (!option.startsWith("--")) refuse("invalid_argument");
    args[option.slice(2)] = argv.length && !argv[0].startsWith("--") ? argv.shift() : true;
  }
  if (typeof args.plan !== "string") refuse("missing_plan_path");
  if (!["acquire", "inspect", "refresh", "release", "recover", "job-start", "job-end", "stage-start", "stage-end", "resume-recovery"].includes(command)) refuse("invalid_command");
  const target = artifactPath(args.plan, "lock");
  const guard = artifactPath(args.plan, "lock.guard");
  if (command === "inspect") return operate(command, args, target, guard);
  ensureRunDirectory(args.plan);
  acquireGuard(guard);
  try {
    return operate(command, args, target, guard);
  } finally {
    unlinkSync(guard);
  }
}

try {
  emit(main(process.argv.slice(2)));
} catch (error) {
  emit({ ok: false, reason: error.reason || "lock_failed", ...error.fields,
    ...(error.reason ? {} : { detail: error.message }) });
  process.exitCode = 1;
}
