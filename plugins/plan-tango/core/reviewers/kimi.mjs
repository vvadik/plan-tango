#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clearOutput, emit, head, parseVerdict, probeCommand, readParams, runProcess, tail } from "./common.mjs";

const AGENT_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "agents", "kimi-reviewer.md");

export const id = "kimi";

export function probe() {
  return probeCommand(id);
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    if (typeof part === "string") return part;
    if (part?.type === "text" && typeof part.text === "string") return part.text;
    return "";
  }).filter(Boolean).join("\n");
}

function parseStream(stdout) {
  let sessionId = null;
  const messages = [];
  for (const line of (stdout || "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    sessionId ||= event.session_id || event.sessionId || event.session?.id || null;
    if (!sessionId && ["session.started", "session.created", "session.start", "init"].includes(event.type)) {
      sessionId = event.id || event.session_id || null;
    }
    const message = event.message && typeof event.message === "object" ? event.message : event;
    const isAssistant = message.role === "assistant" || event.type === "assistant" || (event.type === "message" && message.role === "assistant");
    if (!isAssistant || message.tool_calls || message.toolCalls) continue;
    const text = textFromContent(message.content ?? message.text);
    if (text.trim()) messages.push(text);
  }
  return { session_id: sessionId, agent_text: messages.at(-1) || "" };
}

function buildArgs(params, resumeId) {
  const args = [];
  if (resumeId) args.push("--session", resumeId);
  else args.push("--agent-file", AGENT_FILE);
  if (params.settings?.model) args.push("--model", params.settings.model);
  args.push("--output-format", "stream-json", "--prompt", readFileSync(params.prompt_file, "utf8"));
  return args;
}

function lostSession(stderr) {
  return /session.*(?:not found|does not exist)|no such session|failed to resume/i.test(stderr || "");
}

function errorResult(reason, extra = {}) {
  const stderr = extra.stderr_tail || "";
  const hints = [];
  if (/storage write failed: permission denied/i.test(stderr)) {
    hints.push("When hosted by a sandboxed CLI, allow Kimi session storage (KIMI_CODE_HOME, default ~/.kimi-code) as a writable add-dir; reviewer tools remain read-only.");
  }
  if (/ENOTFOUND|network|ECONNREFUSED/i.test(stderr)) {
    hints.push("When hosted by Codex sandbox, enable sandbox_workspace_write.network_access or run outside the network-restricted sandbox.");
  }
  if (/EMFILE|too many open files/i.test(stderr)) {
    hints.push("Retry the reviewer command with a higher file-descriptor limit, for example `ulimit -n 4096` in the host shell.");
  }
  return { verdict: "ERROR", reviewer: id, reason, fallback_to_fresh: false, ...(hints.length ? { hint: hints.join(" ") } : {}), ...extra };
}

export async function run(params, { verbose = false } = {}) {
  let prompt;
  try {
    prompt = readFileSync(params.prompt_file, "utf8");
    clearOutput(params.output_last_message_file);
  } catch (error) {
    return errorResult("prompt_unreadable", { message: String(error), path: params.prompt_file });
  }
  const resumeId = params.thread_mode === "continue" && params.resume_thread_id ? params.resume_thread_id : null;
  let args = buildArgs(params, resumeId);
  let result = await runProcess("kimi", args, { cwd: params.repo_root, input: "" });
  let fallback = false;
  if (resumeId && result.exit_code !== 0 && lostSession(result.stderr)) {
    fallback = true;
    args = buildArgs(params, null);
    result = await runProcess("kimi", args, { cwd: params.repo_root, input: "" });
  }
  if (result.spawn_error || result.exit_code !== 0) {
    return errorResult("kimi_nonzero_exit", {
      exit_code: result.exit_code,
      stderr_tail: tail(result.stderr),
      raw_stdout: head(result.stdout),
      reviewer_seconds: result.seconds,
      fallback_to_fresh: fallback,
      spawn_error: result.spawn_error,
    });
  }

  let attempts = 1;
  let parsed = parseStream(result.stdout);
  let lastMessage = parsed.agent_text;
  if (!lastMessage.trim()) {
    attempts = 2;
    result = await runProcess("kimi", args, { cwd: params.repo_root, input: "" });
    if (result.spawn_error || result.exit_code !== 0) {
      return errorResult("kimi_nonzero_exit", {
        exit_code: result.exit_code,
        stderr_tail: tail(result.stderr),
        raw_stdout: head(result.stdout),
        reviewer_seconds: result.seconds,
        fallback_to_fresh: fallback,
        attempts,
        retried_empty: true,
      });
    }
    parsed = parseStream(result.stdout);
    lastMessage = parsed.agent_text;
  }
  if (!lastMessage.trim()) {
    return errorResult("kimi_empty_output", {
      stderr_tail: tail(result.stderr),
      reviewer_seconds: result.seconds,
      session_id: parsed.session_id,
      fallback_to_fresh: fallback,
      attempts,
      retried_empty: true,
      raw_output_excerpt: head(result.stdout, 1024),
    });
  }
  if (params.thread_mode === "continue" && !parsed.session_id) {
    return errorResult("continue_unsupported", {
      message: "Kimi did not expose a stable session id in stream-json. Use thread_mode=fresh for this Kimi version.",
      session_id: null,
      reviewer_seconds: result.seconds,
      last_message_path: params.output_last_message_file,
      raw_output_excerpt: head(result.stdout, 1024),
    });
  }
  try {
    writeFileSync(params.output_last_message_file, lastMessage, "utf8");
  } catch (error) {
    return errorResult("wrapper_exception", { message: `Cannot save Kimi response: ${error}` });
  }
  const verdict = await parseVerdict(lastMessage);
  const clean = ["ALLOW", "BLOCK"].includes(verdict.verdict);
  const verboseOutput = verbose || process.env.PLAN_TANGO_WRAPPER_VERBOSE === "1";
  if (clean && !verboseOutput) delete verdict.raw_final_message;
  return {
    ...verdict,
    reviewer: id,
    session_id: parsed.session_id,
    fallback_to_fresh: fallback,
    last_message_path: params.output_last_message_file,
    reviewer_seconds: result.seconds,
    reviewer_stderr_tail: tail(result.stderr, 1024),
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
