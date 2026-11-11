#!/usr/bin/env node
import { homedir, hostname } from "node:os";
import { closeSync, openSync, writeSync, readFileSync, renameSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { artifactPath } from "./runtime-paths.mjs";

const STALE_THRESHOLD_MIN = 30;

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(reason, extra = {}) {
  emit({ ok: false, reason, ...extra });
  process.exit(1);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value.startsWith("--")) {
      const key = value.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        args[key] = next;
        i++;
      } else args[key] = true;
    } else args._.push(value);
  }
  return args;
}

function validSlug(slug) {
  return typeof slug === "string" && /^[A-Za-z0-9._-]+$/.test(slug) ? slug : null;
}

function lockPath(slug, planPath) {
  if (planPath) return artifactPath(planPath, "lock");
  return path.join(homedir(), ".claude", "plans", `${slug}-tango.lock`);
}

function newSessionId() {
  return `${Date.now()}-${randomBytes(4).toString("hex")}`;
}

function sha256OfFile(filePath) {
  try {
    return createHash("sha256").update(readFileSync(filePath)).digest("hex");
  } catch {
    return null;
  }
}

function ageMinutes(iso) {
  const time = new Date(iso).getTime();
  return Number.isNaN(time) ? Infinity : (Date.now() - time) / 60000;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    if (error.code === "EPERM") return true;
    return null;
  }
}

function readLock(slug, planPath) {
  const target = lockPath(slug, planPath);
  if (!existsSync(target)) return null;
  try {
    return JSON.parse(readFileSync(target, "utf8"));
  } catch (error) {
    return { _corrupt: true, error: String(error) };
  }
}

function writeLockAtomic(slug, planPath, payload) {
  const target = lockPath(slug, planPath);
  const temp = `${target}.tmp-${process.pid}-${randomBytes(3).toString("hex")}`;
  const fd = openSync(temp, "w");
  try {
    writeSync(fd, JSON.stringify(payload, null, 2));
  } finally {
    closeSync(fd);
  }
  renameSync(temp, target);
}

function createExclusive(slug, planPath, payload) {
  const target = lockPath(slug, planPath);
  const fd = openSync(target, "wx");
  try {
    writeSync(fd, JSON.stringify(payload, null, 2));
  } finally {
    closeSync(fd);
  }
  return target;
}

function acquireCmd(opts) {
  const slug = validSlug(opts.slug);
  if (!slug) fail("invalid_slug", { got: opts.slug ?? null });
  if (!opts.plan || typeof opts.plan !== "string") fail("missing_plan_path");
  const planPath = path.resolve(opts.plan);
  mkdirSync(path.dirname(lockPath(slug, planPath)), { recursive: true });
  const sessionId = typeof opts.session === "string" && opts.session ? opts.session : newSessionId();
  const now = new Date().toISOString();
  const payload = {
    version: 1,
    slug,
    plan_path: planPath,
    plan_hash_at_acquire: sha256OfFile(planPath),
    session_id: sessionId,
    host: hostname(),
    host_pid: process.pid,
    created_at: now,
    updated_at: now,
  };
  let target;
  try {
    target = createExclusive(slug, planPath, payload);
    emit({ ok: true, acquired: true, session_id: sessionId, lock_path: target, plan_hash: payload.plan_hash_at_acquire });
    return;
  } catch (error) {
    if (error.code !== "EEXIST") fail("open_failed", { error: String(error) });
  }
  target = lockPath(slug, planPath);
  const existing = readLock(slug, planPath);
  if (!existing || existing._corrupt) {
    if (!opts.takeover) fail("lock_corrupt", { lock_path: target, corrupt_payload: existing });
  } else {
    const age = ageMinutes(existing.updated_at);
    const sameHost = existing.host === hostname();
    const ownerDead = sameHost && pidAlive(existing.host_pid) === false;
    const stale = age >= STALE_THRESHOLD_MIN || ownerDead;
    if (!stale) {
      fail(opts.takeover ? "cannot_takeover_fresh_lock" : "lock_held", {
        lock_age_minutes: Number(age.toFixed(2)),
        stale_threshold_minutes: STALE_THRESHOLD_MIN,
        existing_session: existing.session_id,
        existing_plan_path: existing.plan_path,
        existing_pid: existing.host_pid,
      });
    }
    process.stderr.write(`[plan-tango] WARNING: stale lock at ${target} (age ${age.toFixed(1)} min). Overriding.\n`);
  }
  try {
    rmSync(target, { force: true });
    target = createExclusive(slug, planPath, payload);
  } catch (error) {
    fail("takeover_failed", { error: String(error), lock_path: target });
  }
  emit({
    ok: true,
    acquired: true,
    session_id: sessionId,
    lock_path: target,
    plan_hash: payload.plan_hash_at_acquire,
    took_over_stale: !existing?._corrupt,
    took_over_corrupt: Boolean(existing?._corrupt),
  });
}

function refreshCmd(opts) {
  const slug = validSlug(opts.slug);
  if (!slug) fail("invalid_slug");
  if (!opts.session) fail("missing_session_id");
  const planPath = typeof opts.plan === "string" ? path.resolve(opts.plan) : null;
  const existing = readLock(slug, planPath);
  if (!existing) fail("lock_missing");
  if (existing._corrupt) fail("lock_corrupt", { error: existing.error });
  if (existing.session_id !== opts.session) fail("session_mismatch", { expected: opts.session, actual: existing.session_id });
  existing.updated_at = new Date().toISOString();
  if (opts["plan-hash"]) existing.plan_hash_latest = opts["plan-hash"];
  try {
    writeLockAtomic(slug, planPath, existing);
    emit({ ok: true, refreshed: true, lock_path: lockPath(slug, planPath), updated_at: existing.updated_at });
  } catch (error) {
    fail("refresh_write_failed", { error: String(error) });
  }
}

function releaseCmd(opts) {
  const slug = validSlug(opts.slug);
  if (!slug) fail("invalid_slug");
  if (!opts.session) fail("missing_session_id");
  const planPath = typeof opts.plan === "string" ? path.resolve(opts.plan) : null;
  const target = lockPath(slug, planPath);
  if (!existsSync(target)) {
    emit({ ok: true, released: false, note: "already_absent", lock_path: target });
    return;
  }
  const existing = readLock(slug, planPath);
  if (existing?._corrupt) fail("lock_corrupt", { error: existing.error });
  if (existing?.session_id !== opts.session) fail("session_mismatch", { expected: opts.session, actual: existing?.session_id });
  try {
    rmSync(target, { force: true });
    emit({ ok: true, released: true, lock_path: target });
  } catch (error) {
    fail("release_failed", { error: String(error) });
  }
}

function inspectCmd(opts) {
  const slug = validSlug(opts.slug);
  if (!slug) fail("invalid_slug");
  const planPath = typeof opts.plan === "string" ? path.resolve(opts.plan) : null;
  const target = lockPath(slug, planPath);
  const existing = readLock(slug, planPath);
  if (!existing) {
    emit({ ok: true, present: false, lock_path: target });
    return;
  }
  const age = ageMinutes(existing.updated_at);
  emit({
    ok: true,
    present: true,
    lock_path: target,
    ...(existing._corrupt ? { corrupt: true, error: existing.error } : { payload: existing }),
    age_minutes: Number.isFinite(age) ? Number(age.toFixed(2)) : null,
    is_stale: age >= STALE_THRESHOLD_MIN,
  });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (command === "acquire") acquireCmd(args);
  else if (command === "refresh") refreshCmd(args);
  else if (command === "release") releaseCmd(args);
  else if (command === "inspect") inspectCmd(args);
  else {
    process.stderr.write("Usage: lock.mjs <acquire|refresh|release|inspect> --slug <s> [--plan <p>] [--session <id>] [--takeover] [--plan-hash <sha>]\n");
    process.exit(2);
  }
}

main();
