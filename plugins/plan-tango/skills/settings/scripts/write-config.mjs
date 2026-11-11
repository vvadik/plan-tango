#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const COMMON_KEYS = ["max_iter", "thread_mode", "final_check", "lenient", "quiet", "severity_aware", "verbose_report", "update_check"];
const CODEX_KEYS = ["model", "effort", "service_tier", "codex_profile", "extra_codex_config"];

function main() {
  const fileIndex = process.argv.indexOf("--file");
  const tempPath = fileIndex >= 0 ? process.argv[fileIndex + 1] : null;
  if (!tempPath) {
    process.stdout.write('{"error":"missing_arg","detail":"--file is required"}\n');
    process.exit(2);
  }
  let candidate;
  try {
    candidate = JSON.parse(readFileSync(tempPath, "utf8"));
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ error: "invalid_json", detail: String(error) })}\n`);
    process.exit(2);
  }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    process.stdout.write('{"error":"invalid_shape","detail":"Config must be an object"}\n');
    process.exit(2);
  }
  const root = path.resolve(process.env.PLAN_TANGO_HOME || path.join(process.env.HOME || process.env.USERPROFILE || "", ".plan-tango"));
  const hostPath = path.join(root, "hosts", "claude.json");
  let hostConfig = {};
  if (existsSync(hostPath)) {
    try {
      hostConfig = JSON.parse(readFileSync(hostPath, "utf8"));
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ error: "config_invalid_json", detail: String(error) })}\n`);
      process.exit(2);
    }
  }
  let transformed;
  if (candidate.reviewers || candidate.default_reviewer || candidate.plan_dirs) {
    transformed = { ...hostConfig, ...candidate };
  } else {
    transformed = { ...hostConfig, default_reviewer: hostConfig.default_reviewer || "codex" };
    for (const key of COMMON_KEYS) if (key in candidate) transformed[key] = candidate[key];
    const codex = { ...(hostConfig.reviewers?.codex || {}) };
    for (const key of CODEX_KEYS) if (key in candidate) codex[key] = candidate[key];
    transformed.reviewers = { ...(hostConfig.reviewers || {}), codex };
  }
  writeFileSync(tempPath, `${JSON.stringify(transformed, null, 2)}\n`, "utf8");
  const writer = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "core", "scripts", "write-config.mjs");
  const result = spawnSync(process.execPath, [writer, "--file", tempPath, "--scope", "host", "--host", "claude"], {
    stdio: "inherit",
    env: process.env,
    windowsHide: true,
  });
  process.exit(result.status ?? 1);
}

main();
