#!/usr/bin/env node
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import path from "node:path";
import { workspacePath } from "./runtime-paths.mjs";

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value.startsWith("--")) {
      const key = value.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        args[key] = next;
        i++;
      } else args[key] = true;
    } else args._.push(value);
  }
  return args;
}

function validSlug(slug) {
  return typeof slug === "string" && /^[A-Za-z0-9._-]+$/.test(slug);
}

function expectedWorkspace(slug, planPath) {
  if (planPath) return workspacePath(planPath);
  return path.join(process.env.HOME || process.env.USERPROFILE || "", ".claude", "plans", `${slug}-tango.workspace`);
}

function removeWithRetry(target) {
  try {
    rmSync(target, { recursive: true, force: false });
    return { ok: true };
  } catch (error) {
    if (error?.code !== "EBUSY") return { ok: false, error };
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    try {
      rmSync(target, { recursive: true, force: false });
      return { ok: true, note: "retried_after_ebusy" };
    } catch (retryError) {
      return { ok: false, error: retryError };
    }
  }
}

function ensureCmd(slug, planPath) {
  const target = expectedWorkspace(slug, planPath);
  try {
    mkdirSync(target, { recursive: true });
    emit({ ok: true, path: target });
  } catch (error) {
    emit({ ok: false, reason: "mkdir_failed", path: target, error: String(error) });
    process.exit(1);
  }
}

function cleanupCmd(slug, planPath) {
  const expected = expectedWorkspace(slug, planPath);
  if (!existsSync(expected)) {
    emit({ ok: true, path: expected, note: "already_absent" });
    return;
  }
  const parent = path.dirname(expected);
  try {
    const stat = lstatSync(expected);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      emit({ ok: false, reason: "unsafe_workspace", path: expected });
      process.exit(1);
    }
    const realTarget = realpathSync.native(expected);
    const realParent = realpathSync.native(parent);
    if (path.dirname(realTarget) !== realParent || path.basename(realTarget) !== `${slug}-tango.workspace`) {
      emit({ ok: false, reason: "canonical_mismatch", path: expected, real_target: realTarget });
      process.exit(1);
    }
    const cwd = realpathSync.native(process.cwd());
    const relative = path.relative(realTarget, cwd);
    if (cwd === realTarget || (!relative.startsWith("..") && !path.isAbsolute(relative))) {
      process.chdir(realParent);
    }
  } catch (error) {
    emit({ ok: false, reason: "realpath_failed", path: expected, error: String(error) });
    process.exit(1);
  }
  const result = removeWithRetry(expected);
  if (!result.ok) {
    emit({ ok: false, reason: "rm_failed", path: expected, error: String(result.error) });
    process.exit(1);
  }
  emit({ ok: true, path: expected, ...(result.note ? { note: result.note } : {}) });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  const slug = args.slug;
  const planPath = typeof args.plan === "string" ? path.resolve(args.plan) : null;
  if (!validSlug(slug)) {
    emit({ ok: false, reason: "invalid_slug", got: slug ?? null });
    process.exit(2);
  }
  if (command === "ensure") ensureCmd(slug, planPath);
  else if (command === "cleanup") cleanupCmd(slug, planPath);
  else {
    process.stderr.write("Usage: workspace.mjs <ensure|cleanup> --slug <s> [--plan <path>]\n");
    process.exit(2);
  }
}

main();
