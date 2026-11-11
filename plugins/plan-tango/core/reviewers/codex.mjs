#!/usr/bin/env node
import { readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clearOutput, emit, head, parseVerdict, probeCommand, readParams, runChildJson, runProcess, tail } from "./common.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const JSONL_PARSER = path.join(SCRIPT_DIR, "..", "scripts", "parse-codex-jsonl.mjs");
const ROLLOUT_NOISE_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z ERROR codex_core::session: failed to record rollout items: thread [0-9a-f-]+ not found\s*$/;

export const id = "codex";

export function probe() {
  return probeCommand(id);
}

function resolveCodexEntry() {
  const isWin = process.platform === "win32";
  const result = spawnSync(isWin ? "where" : "which", ["codex"], { encoding: "utf8" });
  const found = result.status === 0 ? result.stdout.split(/\r?\n/).map((item) => item.trim()).filter(Boolean) : [];
  if (!isWin && found[0]) return { command: found[0], prefixArgs: [] };
  for (const foundPath of found) {
    const candidate = path.join(path.dirname(foundPath), "node_modules", "@openai", "codex", "bin", "codex.js");
    try {
      if (statSync(candidate).isFile()) return { command: process.execPath, prefixArgs: [candidate] };
    } catch {
      continue;
    }
  }
  if (isWin && process.env.APPDATA) {
    const candidate = path.join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
    try {
      if (statSync(candidate).isFile()) return { command: process.execPath, prefixArgs: [candidate] };
    } catch {
      return { command: "codex", prefixArgs: [] };
    }
  }
  return { command: "codex", prefixArgs: [] };
}

function buildArgs(params, resumeThreadId) {
  const settings = params.settings || {};
  const args = [
    "exec", "-C", params.repo_root, "--json", "--sandbox", "read-only", "--skip-git-repo-check",
    "-o", params.output_last_message_file,
  ];
  if (settings.codex_profile) args.push("-p", settings.codex_profile);
  for (const override of settings.extra_codex_config || []) args.push("-c", override);
  args.push("-c", `model_reasoning_effort="${settings.effort}"`);
  if (settings.service_tier) args.push("-c", `service_tier="${settings.service_tier}"`);
  if (settings.model) args.push("-m", settings.model);
  if (resumeThreadId) args.push("resume", resumeThreadId);
  args.push("-");
  return args;
}

function cleanStderr(stderr) {
  return (stderr || "").split(/\r?\n/).filter((line) => !ROLLOUT_NOISE_RE.test(line)).join("\n");
}

function lostSession(stderr) {
  const cleaned = cleanStderr(stderr);
  return [
    /thread\s+[0-9a-f-]+\s+not found/i,
    /session\s+not\s+found/i,
    /no\s+such\s+session/i,
    /failed to resume.*not\s+found/i,
  ].some((pattern) => pattern.test(cleaned));
}

function errorResult(reason, extra = {}) {
  return { verdict: "ERROR", reviewer: id, reason, fallback_to_fresh: false, ...extra };
}

async function parseJsonl(stdout) {
  const result = await runChildJson(JSONL_PARSER, [], stdout);
  if (!result.ok) return { session_id: null, agent_text: null };
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { session_id: null, agent_text: null };
  }
}

function readLastMessage(filePath, agentText) {
  try {
    return readFileSync(filePath, "utf8") || agentText || "";
  } catch {
    return agentText || "";
  }
}

export async function run(params, { verbose = false } = {}) {
  const settings = params.settings || {};
  if (!settings.effort || typeof settings.effort !== "string") return errorResult("params_invalid_json", { missing_field: "settings.effort" });
  let prompt;
  try {
    prompt = readFileSync(params.prompt_file, "utf8");
    clearOutput(params.output_last_message_file);
  } catch (error) {
    return errorResult("prompt_unreadable", { message: String(error), path: params.prompt_file });
  }
  const entry = resolveCodexEntry();
  const resumeId = params.thread_mode === "continue" && params.resume_thread_id ? params.resume_thread_id : null;
  let args = buildArgs(params, resumeId);
  let result = await runProcess(entry.command, [...entry.prefixArgs, ...args], { cwd: params.repo_root, input: prompt });
  let fallback = false;
  if (resumeId && result.exit_code !== 0 && lostSession(result.stderr)) {
    fallback = true;
    args = buildArgs(params, null);
    clearOutput(params.output_last_message_file);
    result = await runProcess(entry.command, [...entry.prefixArgs, ...args], { cwd: params.repo_root, input: prompt });
  }
  if (result.spawn_error || result.exit_code !== 0) {
    return errorResult("codex_nonzero_exit", {
      exit_code: result.exit_code,
      stderr_tail: tail(cleanStderr(result.stderr)),
      raw_stdout: head(result.stdout),
      reviewer_seconds: result.seconds,
      codex_seconds: result.seconds,
      fallback_to_fresh: fallback,
      spawn_error: result.spawn_error,
    });
  }

  let attempts = 1;
  let parsedJsonl = await parseJsonl(result.stdout);
  let lastMessage = readLastMessage(params.output_last_message_file, parsedJsonl.agent_text);
  if (!lastMessage.trim()) {
    attempts = 2;
    clearOutput(params.output_last_message_file);
    result = await runProcess(entry.command, [...entry.prefixArgs, ...args], { cwd: params.repo_root, input: prompt });
    if (result.spawn_error || result.exit_code !== 0) {
      return errorResult("codex_nonzero_exit", {
        exit_code: result.exit_code,
        stderr_tail: tail(cleanStderr(result.stderr)),
        raw_stdout: head(result.stdout),
        reviewer_seconds: result.seconds,
        codex_seconds: result.seconds,
        fallback_to_fresh: fallback,
        attempts,
        retried_empty: true,
      });
    }
    parsedJsonl = await parseJsonl(result.stdout);
    lastMessage = readLastMessage(params.output_last_message_file, parsedJsonl.agent_text);
  }
  if (!lastMessage.trim()) {
    return errorResult("codex_empty_output", {
      stderr_tail: tail(cleanStderr(result.stderr)),
      reviewer_seconds: result.seconds,
      codex_seconds: result.seconds,
      session_id: parsedJsonl.session_id || null,
      fallback_to_fresh: fallback,
      attempts,
      retried_empty: true,
      raw_output_excerpt: head(result.stdout, 1024),
    });
  }
  const verdict = await parseVerdict(lastMessage);
  const clean = ["ALLOW", "BLOCK"].includes(verdict.verdict);
  const verboseOutput = verbose || process.env.PLAN_TANGO_WRAPPER_VERBOSE === "1";
  if (clean && !verboseOutput) delete verdict.raw_final_message;
  return {
    ...verdict,
    reviewer: id,
    session_id: parsedJsonl.session_id || null,
    fallback_to_fresh: fallback,
    last_message_path: params.output_last_message_file,
    reviewer_seconds: result.seconds,
    reviewer_stderr_tail: tail(cleanStderr(result.stderr), 1024),
    codex_seconds: result.seconds,
    codex_stderr_tail: tail(cleanStderr(result.stderr), 1024),
    exit_code: result.exit_code,
    attempts,
    retried_empty: attempts === 2,
    ...(!clean || verboseOutput ? { raw_output_excerpt: head(result.stdout, 1024) } : {}),
    warnings: verdict.parse_warnings || [],
  };
}

async function main() {
  if (process.argv.includes("--probe")) {
    emit(probe());
    return;
  }
  try {
    emit(await run(readParams(process.argv[2]), { verbose: process.argv.includes("--verbose-output") }));
  } catch (error) {
    emit(errorResult(error.reason || "wrapper_exception", { message: String(error.message || error) }));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
