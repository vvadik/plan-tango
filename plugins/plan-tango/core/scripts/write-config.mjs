#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isCli } from "../registry.mjs";
import { configHome } from "./runtime-paths.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(error, detail, tempPath) {
  try {
    if (tempPath && existsSync(tempPath)) unlinkSync(tempPath);
  } catch {
    void 0;
  }
  emit({ error, detail });
  process.exit(2);
}

function parseArgs(argv) {
  const args = { scope: "shared" };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key.startsWith("--")) args[key.slice(2)] = argv[++i];
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const tempPath = args.file ? path.resolve(args.file) : null;
  if (!tempPath) fail("missing_arg", "--file is required");
  if (!existsSync(tempPath)) fail("temp_missing", `Temp file not found: ${tempPath}`);
  if (!["shared", "host", "reviewer"].includes(args.scope)) fail("invalid_scope", "scope must be shared, host, or reviewer", tempPath);
  if (args.scope === "host" && !isCli(args.host)) fail("missing_host", "A valid --host is required", tempPath);
  if (args.scope === "reviewer" && !isCli(args.reviewer)) fail("missing_reviewer", "A valid --reviewer is required", tempPath);

  let candidate;
  try {
    candidate = JSON.parse(readFileSync(tempPath, "utf8"));
  } catch (error) {
    fail("invalid_json", String(error), tempPath);
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) fail("invalid_shape", "Config must be an object", tempPath);
  const sanitized = Object.fromEntries(Object.entries(candidate).filter(([key]) => !key.startsWith("_")));
  writeFileSync(tempPath, `${JSON.stringify(sanitized, null, 2)}\n`, "utf8");

  mkdirSync(configHome(), { recursive: true });
  const validationRoot = mkdtempSync(path.join(configHome(), ".validate-"));
  const host = args.scope === "host" ? args.host : null;
  const reviewer = args.scope === "reviewer" ? args.reviewer : null;
  let validationError = null;
  try {
    const loaderArgs = ["--merge", "--cli", "{}"];
    if (host) loaderArgs.push("--host", host);
    if (reviewer) loaderArgs.push("--reviewer", reviewer);
    if (args.scope === "shared") loaderArgs.push("--config", tempPath);
    else {
      const relative = args.scope === "host" ? path.join("hosts", `${host}.json`) : path.join("reviewers", `${reviewer}.json`);
      const validationPath = path.join(validationRoot, relative);
      mkdirSync(path.dirname(validationPath), { recursive: true });
      copyFileSync(tempPath, validationPath);
    }
    const validation = spawnSync(process.execPath, [path.join(SCRIPT_DIR, "load-config.mjs"), ...loaderArgs], {
      encoding: "utf8",
      env: { ...process.env, PLAN_TANGO_HOME: validationRoot },
      windowsHide: true,
    });
    if (validation.status !== 0) {
      let parsed = {};
      try { parsed = JSON.parse(validation.stdout); } catch { void 0; }
      validationError = [parsed.error || "validation_failed", parsed.detail || validation.stderr || "Config validation failed"];
    }
  } finally {
    rmSync(validationRoot, { recursive: true, force: true });
  }
  if (validationError) fail(validationError[0], validationError[1], tempPath);

  const relative = args.scope === "shared" ? "config.json" : args.scope === "host" ? path.join("hosts", `${args.host}.json`) : path.join("reviewers", `${args.reviewer}.json`);
  const finalPath = path.join(configHome(), relative);
  const backupPath = `${finalPath}.bak`;
  mkdirSync(path.dirname(finalPath), { recursive: true });
  if (existsSync(finalPath)) {
    try {
      copyFileSync(finalPath, backupPath);
    } catch (error) {
      fail("backup_failed", String(error), tempPath);
    }
  }
  try {
    renameSync(tempPath, finalPath);
  } catch (error) {
    fail("rename_failed", String(error), tempPath);
  }
  emit({ ok: true, path: finalPath, backup_path: existsSync(backupPath) ? backupPath : null, scope: args.scope });
}

main();
