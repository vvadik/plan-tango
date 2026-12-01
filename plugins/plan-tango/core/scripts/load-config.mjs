#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
import { isCli, reviewerDefaults, validateReviewerSettings } from "../registry.mjs";
import path from "node:path";
import { configHome, defaultPlanDirs } from "./runtime-paths.mjs";

const COMMON_DEFAULTS = Object.freeze({
  max_iter: 6,
  final_check: "never",
  lenient: false,
  quiet: false,
  severity_aware: true,
  verbose_report: false,
  update_check: true,
});
const COMMON_KEYS = Object.keys(COMMON_DEFAULTS);
const REVIEWER_KEYS = [...new Set(Object.values(reviewerDefaults).flatMap(Object.keys))];
const ALL_KEYS = [...COMMON_KEYS, ...REVIEWER_KEYS];
const CLI_ONLY_KEYS = new Set(["reviewer", "final_check_flag", "continue_thread", "fresh_each", "fast", "verbose_report_flag"]);

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(error, detail, extra = {}) {
  emit({ error, detail, ...extra });
  process.exit(2);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value === "--help" || value === "-h") args.help = true;
    else if (value.startsWith("--")) {
      const key = value.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        args[key] = next;
        i++;
      } else args[key] = true;
    }
  }
  return args;
}

function validateValue(key, value, source) {
  const typeError = () => fail("invalid_type", `${key} has invalid type`, { field: key, source, got: typeof value });
  if (key === "max_iter" && (!Number.isInteger(value) || value < 1 || value > 12)) {
    fail("invalid_value", "max_iter must be an integer from 1 to 12", { field: key, source });
  } else if (key === "final_check" && value !== "never") {
    fail("final_check_unsupported", "Only final_check=never is supported", { field: key, source });
  } else if (["lenient", "quiet", "severity_aware", "verbose_report", "update_check"].includes(key) && typeof value !== "boolean") {
    typeError();
  }
}

function readObject(filePath, source, allowedKeys, { optional = true, migrate = false } = {}) {
  if (!existsSync(filePath)) {
    if (optional) return {};
    fail("config_missing", `Config does not exist: ${filePath}`, { source });
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    fail("config_invalid_json", `${filePath}: ${error.message}`, { source });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("config_invalid_shape", `${filePath} must contain a JSON object`, { source });
  }
  const output = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key.startsWith("_")) continue;
    if (migrate && REVIEWER_KEYS.includes(key)) fail("config_migration_required", filePath + ": move " + key + " to reviewers/<id>.json or hosts/<host>.json → reviewers.<id>", { field: key, source, path: filePath });
    if (!allowedKeys.includes(key)) {
      fail("config_unknown_key", `${filePath} contains unknown key ${key}`, { field: key, source });
    }
    if (ALL_KEYS.includes(key)) validateValue(key, value, source);
    output[key] = value;
  }
  if (output.plan_dirs !== undefined && (!Array.isArray(output.plan_dirs) || output.plan_dirs.some((item) => typeof item !== "string"))) {
    fail("invalid_type", "plan_dirs must be an array of strings", { field: "plan_dirs", source });
  }
  return output;
}

function mapCli(cli) {
  if (!cli || typeof cli !== "object" || Array.isArray(cli)) fail("cli_invalid_shape", "--cli must be a JSON object");
  if ("no_final_check" in cli || "force_final_check" in cli) {
    fail("removed_flag", "Use --final-check or omit it; old final-check flags were removed");
  }
  for (const key of Object.keys(cli)) {
    if (!ALL_KEYS.includes(key) && !CLI_ONLY_KEYS.has(key)) fail("cli_unknown_key", `Unknown CLI setting ${key}`, { field: key });
    if (ALL_KEYS.includes(key)) validateValue(key, cli[key], "cli");
  }
  if (cli.continue_thread === true && cli.fresh_each === true) fail("conflicting_flags", "continue_thread and fresh_each are mutually exclusive");
  const output = {};
  for (const key of ALL_KEYS) if (key in cli) output[key] = cli[key];
  if (cli.final_check_flag === true) output.final_check = "always";
  if (cli.continue_thread === true) output.thread_mode = "continue";
  if (cli.fresh_each === true) output.thread_mode = "fresh";
  if (cli.fast === true) output.service_tier = "fast";
  if (cli.verbose_report_flag === true) output.verbose_report = true;
  for (const [key, value] of Object.entries(output)) validateValue(key, value, "cli");
  return output;
}

function mergeLayer(merged, sources, layer, source) {
  for (const [key, value] of Object.entries(layer)) {
    if (!ALL_KEYS.includes(key)) continue;
    merged[key] = value;
    sources[key] = source;
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.merge) {
    process.stdout.write("Usage: load-config.mjs --merge --cli '<json>' [--host <h>] [--reviewer <id>] [--config <path>]\n");
    process.exit(args.help ? 0 : 2);
  }
  const host = args.host ?? null;
  if (host === "kimi") fail("removed_host", "Kimi is no longer a host");
  if (host !== null && !isCli(host)) fail("unknown_host", "Unknown host " + host);
  let cli;
  try {
    cli = JSON.parse(typeof args.cli === "string" ? args.cli : "{}");
  } catch (error) {
    fail("cli_invalid_json", String(error));
  }
  const cliLayer = mapCli(cli);
  const root = configHome();
  const sharedPath = typeof args.config === "string" ? path.resolve(args.config) : path.join(root, "config.json");
  const shared = readObject(sharedPath, "shared_config", COMMON_KEYS, { optional: typeof args.config !== "string", migrate: true });
  const hostPath = host ? path.join(root, "hosts", host + ".json") : null;
  const hostConfig = hostPath ? readObject(hostPath, "host_config", [...COMMON_KEYS, "default_reviewer", "plan_dirs", "reviewers"], { migrate: true }) : {};
  const warnings = [];
  let defaultReviewer = hostConfig.default_reviewer ?? null;
  if (defaultReviewer === "kimi") {
    defaultReviewer = null;
    warnings.push(hostPath + ": Kimi was removed. Choose a reviewer.");
  }
  if (cli.reviewer !== undefined && args.reviewer !== undefined && cli.reviewer !== args.reviewer) fail("reviewer_conflict", "Conflicting reviewer arguments");
  const reviewer = cli.reviewer ?? args.reviewer ?? defaultReviewer;
  for (const id of [reviewer, defaultReviewer]) {
    if (id === "kimi") fail("removed_reviewer", "Kimi was removed. Select a new reviewer.");
    if (id !== null && !isCli(id)) fail("unknown_reviewer", "Unknown reviewer " + id);
    if (id !== null && id === host) fail("same_host_reviewer", "The reviewer must be different from the host");
  }
  const overrides = hostConfig.reviewers ?? {};
  if (typeof overrides !== "object" || Array.isArray(overrides)) fail("config_invalid_shape", "reviewers must be an object");
  function validate(id, values, source) {
    if (!values || typeof values !== "object" || Array.isArray(values)) fail("config_invalid_shape", source + " must be an object");
    const problem = validateReviewerSettings(id, values);
    if (problem) fail(problem.error, problem.detail, { ...problem, source });
  }
  for (const [id, settings] of Object.entries(overrides)) {
    if (id === "kimi") {
      warnings.push(hostPath + ": ignoring removed reviewers.kimi");
      continue;
    }
    if (id === host) fail("same_host_reviewer", "The reviewer override must differ from the host");
    validate(id, settings, hostPath + " → reviewers." + id);
  }
  const reviewerPath = reviewer ? path.join(root, "reviewers", reviewer + ".json") : null;
  const reviewerConfig = reviewerPath ? readObject(reviewerPath, "reviewer_config", Object.keys(reviewerDefaults[reviewer])) : {};
  const reviewerCli = Object.fromEntries(Object.entries(cliLayer).filter(([key]) => REVIEWER_KEYS.includes(key)));
  if (reviewer) {
    validate(reviewer, reviewerConfig, reviewerPath);
    validate(reviewer, reviewerCli, "cli");
  } else if (Object.keys(reviewerCli).length) {
    fail("reviewer_missing", "Select a reviewer before specifying reviewer settings");
  }
  const merged = { ...COMMON_DEFAULTS, ...(reviewer ? reviewerDefaults[reviewer] : {}) };
  const sources = Object.fromEntries(Object.keys(merged).map((key) => [key, "default"]));
  mergeLayer(merged, sources, shared, "shared_config");
  mergeLayer(merged, sources, hostConfig, "host_config");
  mergeLayer(merged, sources, reviewerConfig, "reviewer_config");
  mergeLayer(merged, sources, overrides[reviewer] || {}, "host_reviewer_config");
  mergeLayer(merged, sources, cliLayer, "cli");
  emit({ merged, sources, warnings, host, reviewer, default_reviewer: defaultReviewer,
    plan_dirs: hostConfig.plan_dirs || defaultPlanDirs(host),
    paths: { root, shared: sharedPath, host: hostPath, reviewer: reviewerPath } });
}

main();
