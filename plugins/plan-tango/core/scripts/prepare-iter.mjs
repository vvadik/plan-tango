#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const RESET_BLOCK = "<reset_iteration>\nYou are reviewing this plan again. IGNORE your previous verdicts and findings from earlier\nturns in this thread — the plan may have changed substantively. Read the plan from scratch\nas if you were a new auditor. Do not anchor on prior conclusions.\n</reset_iteration>\n\n";
const SETTINGS_KEYS = {
  codex: new Set(["effort", "model", "service_tier", "codex_profile", "extra_codex_config"]),
  kimi: new Set(["model"]),
};

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fail(error, detail) {
  emit({ ok: false, error, detail });
  process.exit(1);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (key === "--repo-evidence") {
      i++;
      continue;
    }
    if (key === "--help" || key === "-h") args.help = true;
    else if (key.startsWith("--")) {
      args[key.slice(2)] = argv[++i];
    }
  }
  return args;
}

function parseSettings(json, reviewer) {
  let settings;
  try {
    settings = JSON.parse(json);
  } catch (error) {
    fail("settings_invalid_json", String(error));
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) fail("settings_invalid_shape", "Settings must be an object");
  const allowed = SETTINGS_KEYS[reviewer];
  if (!allowed) fail("unknown_reviewer", `Unknown reviewer ${reviewer}`);
  for (const key of Object.keys(settings)) {
    if (!allowed.has(key)) fail("settings_extra_key", `${key} is not valid for reviewer ${reviewer}`);
  }
  if (reviewer === "codex" && (typeof settings.effort !== "string" || !settings.effort)) fail("settings_missing_effort", "Codex requires effort");
  return Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== null && value !== "" && (!Array.isArray(value) || value.length)));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write("Usage: prepare-iter.mjs --slug <s> --iter <N> --reviewer <id> --plan <p> --repo-root <p> --thread-mode <fresh|continue> --resume-thread-id <id|null> --state-settings '<json>' --workspace <p> --template <p>\n");
    return;
  }
  args.reviewer ||= "codex";
  const required = ["slug", "iter", "reviewer", "plan", "repo-root", "thread-mode", "state-settings", "workspace", "template"];
  for (const key of required) if (!args[key]) fail("missing_arg", `--${key} is required`);
  const iter = Number(args.iter);
  if (!Number.isInteger(iter) || iter < 1) fail("invalid_arg", "iter must be a positive integer");
  if (!["fresh", "continue"].includes(args["thread-mode"])) fail("invalid_arg", "thread-mode must be fresh or continue");
  const rawResume = args["resume-thread-id"];
  const canResume = args["thread-mode"] === "continue" && iter >= 2 && rawResume && !["null", "undefined"].includes(rawResume);
  let template;
  let plan;
  try {
    template = readFileSync(args.template, "utf8");
    plan = readFileSync(args.plan, "utf8");
  } catch (error) {
    fail("input_unreadable", String(error));
  }
  const prompt = template
    .replace("{{RESET_BLOCK}}", canResume ? RESET_BLOCK : "")
    .replace("{{REPO_EVIDENCE_NOTE}}", "Repository state is available via your tools at cwd. Inspect referenced files when checking claims.")
    .replace("{{PLAN_BODY}}", () => plan);
  const workspace = args.workspace.replace(/\\/g, "/");
  const promptFile = path.posix.join(workspace, `iter${iter}.prompt.md`);
  const paramsFile = path.posix.join(workspace, `iter${iter}.params.json`);
  const lastMessageFile = path.posix.join(workspace, `iter${iter}.last-message.txt`);
  const params = {
    reviewer: args.reviewer,
    prompt_file: promptFile,
    repo_root: args["repo-root"],
    iter,
    slug: args.slug,
    output_last_message_file: lastMessageFile,
    settings: parseSettings(args["state-settings"], args.reviewer),
    thread_mode: args["thread-mode"],
    resume_thread_id: canResume ? rawResume : null,
  };
  try {
    writeFileSync(promptFile, prompt, "utf8");
    writeFileSync(paramsFile, `${JSON.stringify(params, null, 2)}\n`, "utf8");
    writeFileSync(lastMessageFile, "", "utf8");
  } catch (error) {
    fail("artifact_unwritable", String(error));
  }
  emit({
    ok: true,
    prompt_file: promptFile,
    params_file: paramsFile,
    last_message_file: lastMessageFile,
    prompt_lines: prompt.split("\n").length,
    prompt_bytes: Buffer.byteLength(prompt, "utf8"),
    params_bytes: Buffer.byteLength(JSON.stringify(params), "utf8"),
  });
}

main();
