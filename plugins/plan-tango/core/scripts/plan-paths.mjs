#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync, statSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { defaultPlanDirs, expandHome, slugForPlan } from "./runtime-paths.mjs";

const MIN_PLAN_BYTES = 200;
const MAX_SCANNED_DIRS = 5000;

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function fail(reason, extra = {}) {
  emit({ ok: false, reason, ...extra });
  process.exit(1);
}

function parseArgs(argv) {
  const args = { _: [], root: [] };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (!value.startsWith("--")) {
      args._.push(value);
      continue;
    }
    const key = value.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      if (key === "root") args.root.push(next);
      else args[key] = next;
      i++;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function validateCmd(rawPath) {
  if (!rawPath || typeof rawPath !== "string") fail("no_path_provided");
  const resolvedPath = path.resolve(expandHome(rawPath));
  if (!existsSync(resolvedPath)) fail("file_missing", { path: resolvedPath });
  let stat;
  try {
    stat = statSync(resolvedPath);
  } catch (error) {
    fail("stat_failed", { path: resolvedPath, error: String(error) });
  }
  if (!stat.isFile()) fail("not_file", { path: resolvedPath });
  if (!/\.md$/i.test(resolvedPath)) fail("not_markdown", { path: resolvedPath });
  if (stat.size < MIN_PLAN_BYTES) {
    fail("plan_too_small", { path: resolvedPath, size: stat.size, min: MIN_PLAN_BYTES });
  }
  let realPlan;
  try {
    realPlan = realpathSync(resolvedPath);
  } catch (error) {
    fail("realpath_failed", { path: resolvedPath, error: String(error) });
  }
  emit({
    ok: true,
    plan_path: realPlan,
    slug: slugForPlan(realPlan),
    plan_size_bytes: stat.size,
    mtime_iso: new Date(stat.mtimeMs).toISOString(),
  });
}

function walkMarkdown(root, output, scanned) {
  if (scanned.count >= MAX_SCANNED_DIRS || !existsSync(root)) return;
  let entries;
  try {
    const stat = statSync(root);
    if (!stat.isDirectory()) return;
    scanned.count++;
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) {
      if ([".git", "node_modules"].includes(entry.name) || entry.name.endsWith("-tango.workspace")) continue;
      walkMarkdown(full, output, scanned);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      try {
        const stat = statSync(full);
        output.push({ path: full, name: entry.name, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        continue;
      }
    }
  }
}

function listMdFiles(roots, limit = null) {
  const entries = [];
  const scanned = { count: 0 };
  for (const root of roots) walkMarkdown(path.resolve(expandHome(root)), entries, scanned);
  const unique = [...new Map(entries.map((entry) => [entry.path, entry])).values()];
  unique.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return limit ? unique.slice(0, limit) : unique;
}

function rootsFor(args) {
  return args.root.length ? args.root : defaultPlanDirs(typeof args.host === "string" ? args.host : "claude");
}

function newestCmd(args) {
  const top = listMdFiles(rootsFor(args), 1)[0];
  if (!top) {
    emit({ ok: true, found: false });
    return;
  }
  emit({
    ok: true,
    found: true,
    plan_path: top.path,
    slug: slugForPlan(top.path),
    plan_size_bytes: top.size,
    mtime_iso: new Date(top.mtimeMs).toISOString(),
  });
}

function listRecentCmd(args) {
  const limit = Number(args["list-recent"]) > 0 ? Number(args["list-recent"]) : 5;
  emit({
    ok: true,
    recent: listMdFiles(rootsFor(args), limit).map((entry) => ({
      plan_path: entry.path,
      slug: slugForPlan(entry.path),
      size: entry.size,
      mtime_iso: new Date(entry.mtimeMs).toISOString(),
    })),
  });
}

function detectRepoFromPlanText(planPath) {
  try {
    const head = readFileSync(planPath, "utf8").slice(0, 4096);
    const cwdLine = head.match(/^\s*(?:cwd|repo|repo[_-]root)\s*[:=]\s*["']?([^"'\n]+)/im);
    if (cwdLine) return cwdLine[1].trim();
    const winPath = head.match(/\b[A-Za-z]:\\(?:dev|repo|projects)\\[A-Za-z0-9 _\\-]+/);
    if (winPath) return winPath[0].trim();
    const posixPath = head.match(/\/(?:[a-z]|home\/[^/]+)\/(?:dev|repo|projects)\/[A-Za-z0-9 _-]+/);
    if (posixPath) return posixPath[0].trim();
  } catch {
    return null;
  }
  return null;
}

function gitTopLevel(cwd) {
  const result = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

function resolveRepoCmd(opts) {
  const cwd = opts.cwd && typeof opts.cwd === "string" ? path.resolve(opts.cwd) : process.cwd();
  const planPath = opts.plan && typeof opts.plan === "string" ? opts.plan : null;
  const hint = planPath && existsSync(planPath) ? detectRepoFromPlanText(planPath) : null;
  if (!existsSync(cwd) || !statSync(cwd).isDirectory()) fail("repo_unavailable", { cwd });
  const canonical = realpathSync(cwd);
  const top = gitTopLevel(canonical);
  if (!top) {
    for (let dir = canonical; ; dir = path.dirname(dir)) {
      if (existsSync(path.join(dir, ".git"))) fail("repo_unavailable", { cwd: canonical });
      if (dir === path.dirname(dir)) break;
    }
  }
  emit({ ok: true, repo_root: top ? realpathSync(top) : canonical,
    source: top ? "cwd+git" : "cwd_no_git", ...(hint ? { plan_repo_hint: hint } : {}) });

}

function hashCmd(target) {
  if (!target || typeof target !== "string") fail("no_path_provided");
  const resolved = path.resolve(target);
  if (!existsSync(resolved)) fail("file_missing", { path: resolved });
  try {
    const buf = readFileSync(resolved);
    const hash = createHash("sha256").update(buf).digest("hex");
    emit({ ok: true, path: resolved, hash, short: hash.slice(0, 12), bytes: buf.length });
  } catch (error) {
    fail("read_failed", { path: resolved, error: String(error) });
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.validate) validateCmd(typeof args.validate === "string" ? args.validate : args._[0]);
  else if (args.newest) newestCmd(args);
  else if (args["list-recent"]) listRecentCmd(args);
  else if (args["resolve-repo"]) resolveRepoCmd(args);
  else if (args.hash) hashCmd(typeof args.hash === "string" ? args.hash : args._[0]);
  else {
    process.stderr.write("Usage: plan-paths.mjs --validate <path> | --newest [--host <h>] [--root <p>] | --list-recent [N] | --resolve-repo [--cwd <dir>] [--plan <path>] | --hash <path>\n");
    process.exit(2);
  }
}

main();
