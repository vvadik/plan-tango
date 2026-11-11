#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { configHome, defaultPlanDirs } from "./runtime-paths.mjs";

const COMMON_DEFAULTS = Object.freeze({
  max_iter: 6,
  thread_mode: "continue",
  final_check: "never",
  lenient: false,
  quiet: false,
  severity_aware: true,
  verbose_report: false,
  update_check: true,
});
const REVIEWER_DEFAULTS = Object.freeze({
  model: null,
  effort: "high",
  service_tier: null,
  codex_profile: null,
  extra_codex_config: [],
});
const DEFAULTS = Object.freeze({ ...COMMON_DEFAULTS, ...REVIEWER_DEFAULTS });
const COMMON_KEYS = Object.freeze(Object.keys(COMMON_DEFAULTS));
const REVIEWER_KEYS = Object.freeze(Object.keys(REVIEWER_DEFAULTS));
const ALL_KEYS = Object.freeze(Object.keys(DEFAULTS));
const HOST_DEFAULT_REVIEWERS = Object.freeze({ claude: "codex", kimi: "codex", codex: "kimi" });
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
  if (["model", "codex_profile"].includes(key)) {
    if (value !== null && typeof value !== "string") typeError();
  } else if (key === "service_tier") {
    if (value !== null && typeof value !== "string") typeError();
    if (![null, "fast", "flex"].includes(value)) {
      fail("invalid_value", "service_tier must be null, fast, or flex", { field: key, source });
    }
  } else if (key === "effort" && !["none", "minimal", "low", "medium", "high", "xhigh"].includes(value)) {
    fail("invalid_value", "effort must be none, minimal, low, medium, high, or xhigh", { field: key, source });
  } else if (key === "max_iter" && (!Number.isInteger(value) || value < 1 || value > 12)) {
    fail("invalid_value", "max_iter must be an integer from 1 to 12", { field: key, source });
  } else if (key === "thread_mode" && !["fresh", "continue"].includes(value)) {
    fail("invalid_value", "thread_mode must be fresh or continue", { field: key, source });
  } else if (key === "final_check") {
    if (["auto", "force"].includes(value)) {
      fail("removed_value", `final_check=${value} was removed; use ${value === "auto" ? "never" : "always"}`, { field: key, source });
    }
    if (!["never", "always"].includes(value)) fail("invalid_value", "final_check must be never or always", { field: key, source });
  } else if (["lenient", "quiet", "severity_aware", "verbose_report", "update_check"].includes(key) && typeof value !== "boolean") {
    typeError();
  } else if (key === "extra_codex_config") {
    if (!Array.isArray(value)) typeError();
    if (value.some((item) => typeof item !== "string" || !item.includes("="))) {
      fail("invalid_value", "extra_codex_config items must be key=value strings", { field: key, source });
    }
    const forbidden = /^(?:sandbox|sandbox_permissions|approval_policy|ask_for_approval)\s*=/;
    if (value.some((item) => forbidden.test(item))) {
      fail("unsafe_override", "Codex sandbox and approval settings cannot be overridden", { field: key, source });
    }
  }
}

function readObject(filePath, source, allowedKeys, { optional = true, legacy = false } = {}) {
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
    if (!allowedKeys.includes(key)) {
      fail("config_unknown_key", `${filePath} contains unknown key ${key}`, { field: key, source });
    }
    if (ALL_KEYS.includes(key)) validateValue(key, value, source);
    output[key] = value;
  }
  if (!legacy && output.default_reviewer !== undefined && !["codex", "kimi"].includes(output.default_reviewer)) {
    fail("invalid_value", "default_reviewer must be codex or kimi", { field: "default_reviewer", source });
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
  const host = typeof args.host === "string" ? args.host : "claude";
  if (!Object.hasOwn(HOST_DEFAULT_REVIEWERS, host)) fail("unknown_host", `Unknown host ${host}`);
  let cli;
  try {
    cli = JSON.parse(typeof args.cli === "string" ? args.cli : "{}");
  } catch (error) {
    fail("cli_invalid_json", String(error));
  }
  const cliLayer = mapCli(cli);
  const root = configHome();
  const sharedPath = typeof args.config === "string" ? path.resolve(args.config) : path.join(root, "config.json");
  const legacyPath = path.join(homedir(), ".claude", "plan-tango", "config.json");
  const useLegacy = host === "claude" && typeof args.config !== "string" && !existsSync(sharedPath) && existsSync(legacyPath);
  const shared = readObject(sharedPath, "shared_config", ALL_KEYS, { optional: typeof args.config !== "string" });
  const legacy = useLegacy ? readObject(legacyPath, "legacy_config", ALL_KEYS) : {};
  const hostPath = path.join(root, "hosts", `${host}.json`);
  const hostConfig = readObject(hostPath, "host_config", [...COMMON_KEYS, "default_reviewer", "plan_dirs", "reviewers"]);
  const provisionalReviewer = cli.reviewer || args.reviewer || hostConfig.default_reviewer || HOST_DEFAULT_REVIEWERS[host];
  if (!["codex", "kimi"].includes(provisionalReviewer)) fail("invalid_value", "reviewer must be codex or kimi", { field: "reviewer" });
  const reviewerPath = path.join(root, "reviewers", `${provisionalReviewer}.json`);
  const reviewerConfig = readObject(reviewerPath, "reviewer_config", [...REVIEWER_KEYS, "thread_mode"]);
  const reviewerOverrides = hostConfig.reviewers || {};
  if (!reviewerOverrides || typeof reviewerOverrides !== "object" || Array.isArray(reviewerOverrides)) {
    fail("config_invalid_shape", "reviewers must be an object", { source: "host_config" });
  }
  for (const [reviewerId, override] of Object.entries(reviewerOverrides)) {
    if (!["codex", "kimi"].includes(reviewerId)) fail("invalid_value", `Unknown reviewer override ${reviewerId}`, { source: "host_config" });
    if (!override || typeof override !== "object" || Array.isArray(override)) {
      fail("config_invalid_shape", `reviewers.${reviewerId} must be an object`, { source: "host_config" });
    }
    for (const [key, value] of Object.entries(override)) {
      if (!ALL_KEYS.includes(key)) fail("config_unknown_key", `Unknown host reviewer key ${key}`, { field: key, source: "host_reviewer_config" });
      validateValue(key, value, "host_reviewer_config");
    }
  }
  const hostReviewerConfig = reviewerOverrides[provisionalReviewer] || {};

  const merged = { ...DEFAULTS };
  const sources = Object.fromEntries(ALL_KEYS.map((key) => [key, "default"]));
  mergeLayer(merged, sources, shared, "shared_config");
  mergeLayer(merged, sources, legacy, "legacy_config");
  mergeLayer(merged, sources, reviewerConfig, "reviewer_config");
  mergeLayer(merged, sources, hostConfig, "host_config");
  mergeLayer(merged, sources, hostReviewerConfig, "host_reviewer_config");
  mergeLayer(merged, sources, cliLayer, "cli");
  for (const key of ALL_KEYS) validateValue(key, merged[key], sources[key]);
  if (host !== "claude" && merged.final_check !== "never") {
    fail("final_check_unsupported", `Host ${host} supports only final_check=never in this release`, { field: "final_check" });
  }
  emit({
    merged,
    sources,
    warnings: useLegacy ? [`Using legacy Claude config ${legacyPath}`] : [],
    host,
    reviewer: provisionalReviewer,
    default_reviewer: hostConfig.default_reviewer || HOST_DEFAULT_REVIEWERS[host],
    plan_dirs: hostConfig.plan_dirs || defaultPlanDirs(host),
    paths: { root, shared: sharedPath, host: hostPath, reviewer: reviewerPath, legacy: useLegacy ? legacyPath : null },
  });
}

main();
