import { StringDecoder } from "node:string_decoder";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts");

export function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export function tail(value, max = 2048) {
  return !value || value.length <= max ? value || "" : value.slice(-max);
}

export function head(value, max = 4096) {
  return !value || value.length <= max ? value || "" : value.slice(0, max);
}

// Only construct these errors with controlled diagnostics, never reviewer output.
export class ReviewerDiagnostic extends Error {}

export function reviewerErrorMessage(error) {
  if (error instanceof ReviewerDiagnostic) return error.message;
  if (error instanceof SyntaxError) return "Reviewer returned invalid JSON";
  switch (error?.code) {
    case "ENOENT": return "Required file or executable is missing";
    case "EACCES":
    case "EPERM": return "Permission denied during reviewer setup or output handling";
    case "ENOSPC": return "No space available for reviewer files";
    case "ERR_INVALID_URL": return "Reviewer returned an invalid endpoint URL";
    case "ECONNREFUSED":
    case "ECONNRESET": return "Connection to the reviewer endpoint failed";
    default: return "Unexpected error while setting up the reviewer or handling its response";
  }
}

export function readParams(filePath) {
  if (!filePath) throw Object.assign(new Error("params path is required"), { reason: "params_missing" });
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    throw Object.assign(new Error(`Cannot read params: ${error}`), { reason: "params_unreadable" });
  }
  let params;
  try {
    params = JSON.parse(raw);
  } catch (error) {
    throw Object.assign(new Error(`Invalid params JSON: ${error}`), { reason: "params_invalid_json" });
  }
  for (const field of ["prompt_file", "repo_root", "output_last_message_file"]) {
    if (typeof params[field] !== "string" || !params[field]) {
      throw Object.assign(new Error(`Missing params field ${field}`), { reason: "params_invalid_json", field });
    }
  }
  return params;
}

export function runProcess(command, args, { cwd, input = "", env = process.env,
    timeoutMs = Number(process.env.PLAN_TANGO_REVIEW_TIMEOUT_MS) || 600000, beforeInput } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const group = process.platform !== "win32";
    const child = spawn(command, args, { cwd, env, detached: group, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const output = new StringDecoder("utf8");
    const diagnostics = new StringDecoder("utf8");
    let stdout = "", stderr = "", reason, killTimer, spawnError, preflightMessage, sent = false;
    let stdoutBytes = 0, stderrBytes = 0, offset = 0;
    function signal(name) {
      try {
        if (group && child.pid) process.kill(-child.pid, name);
        else child.kill(name);
      } catch (error) {
        if (error.code !== "ESRCH") spawnError = error.message;
      }
    }
    function stop(code) {
      if (reason) return;
      reason = code;
      child.stdin.destroy();
      signal("SIGTERM");
      killTimer = setTimeout(() => signal("SIGKILL"), 3000);
    }
    function send() {
      if (!sent && !reason) {
        sent = true;
        child.stdin.end(input, "utf8");
      }
    }
    const interrupt = () => stop("reviewer_interrupted");
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);
    const timer = setTimeout(() => stop("reviewer_timeout"), timeoutMs);
    const preflight = beforeInput ? setTimeout(() => stop("reviewer_profile_unverified"), 15000) : null;
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > 16 * 1024 * 1024) return stop("reviewer_output_limit");
      stdout += output.write(chunk);
      if (beforeInput && !sent && !reason) {
        let newline;
        while (!sent && (newline = stdout.indexOf("\n", offset)) >= 0) {
          try {
            if (beforeInput(JSON.parse(stdout.slice(offset, newline)))) {
              clearTimeout(preflight);
              send();
            }
          } catch (error) {
            preflightMessage = reviewerErrorMessage(error);
            return stop("reviewer_profile_unverified");
          }
          offset = newline + 1;
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > 1024 * 1024) return stop("reviewer_output_limit");
      stderr += diagnostics.write(chunk);
    });
    child.on("error", (error) => { spawnError = error.message; });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(preflight);
      clearTimeout(killTimer);
      if (reason) signal("SIGKILL");
      process.removeListener("SIGINT", interrupt);
      process.removeListener("SIGTERM", interrupt);
      resolve({ exit_code: reason ? null : code, stdout: stdout + output.end(),
        stderr: stderr + diagnostics.end(), ...(reason ? { reason } : {}),
        ...(preflightMessage ? { preflight_message: preflightMessage } : {}),
        ...(spawnError ? { spawn_error: spawnError } : {}),
        seconds: Number(((Date.now() - started) / 1000).toFixed(2)) });
    });
    if (!beforeInput) send();
  });
}

export function runChildJson(scriptPath, args = [], input = "") {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env: process.env,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (error) => resolve({ ok: false, error: String(error), stderr }));
    child.on("close", (code) => resolve({ ok: code === 0, stdout, stderr, exit_code: code }));
    child.stdin.end(input, "utf8");
  });
}

export async function parseVerdict(text) {
  const result = await runChildJson(path.join(SCRIPTS_DIR, "parse-verdict.mjs"), ["--from-text"], text);
  if (!result.ok) {
    return { verdict: "ERROR", reason: "wrapper_exception", message: "Verdict parser failed", stderr_tail: tail(result.stderr || result.error, 1024) };
  }
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    return { verdict: "ERROR", reason: "wrapper_exception", message: `Verdict parser returned invalid JSON: ${error}` };
  }
}

export function clearOutput(filePath) {
  writeFileSync(filePath, "", "utf8");
}

export function resolveBinary(command, env = process.env) {
  if (path.isAbsolute(command)) return realpathSync(command);
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      return realpathSync(candidate);
    } catch {
      continue;
    }
  }
  return null;
}

export function probeCommand(id, command = id, env = process.env) {
  const executable = resolveBinary(command, env);
  if (!executable) return { ok: false, reviewer: id, command, version: null, error: command + " not found in PATH" };
  const result = spawnSync(executable, ["--version"], {
    encoding: "utf8",
    env,
    timeout: 15000,
    shell: process.platform === "win32",
    windowsHide: true,
  });
  const version = (result.stdout || "").trim();
  return {
    ok: result.status === 0 && Boolean(version),
    reviewer: id,
    command: executable,
    version: version || null,
    error: result.status === 0 && version ? null : (result.stderr || result.error?.message || `${command} --version failed`).trim(),
  };
}

export function ndjson(stdout) {
  return stdout.split(/\r?\n/).filter(Boolean).map(line => {
    if (Buffer.byteLength(line) > 1024 * 1024) throw new ReviewerDiagnostic("NDJSON line is too large");
    return JSON.parse(line);
  });
}

export async function textResult(reviewer, params, text, sessionId, seconds) {
  if (!text?.trim()) return { reviewer, verdict: "MALFORMED", reason: "reviewer_empty_output" };
  writeFileSync(params.output_last_message_file, text, { mode: 0o600 });
  const result = await parseVerdict(text);
  if (result.verdict === "BLOCK" && result.findings?.some(item =>
    !item.title?.trim() || !item.location?.trim() || !item.problem?.trim() || !item.fix?.trim())) {
    return { reviewer, verdict: "MALFORMED", reason: "incomplete_finding" };
  }
  delete result.raw_final_message;
  return { ...result, reviewer, session_id: sessionId, reviewer_seconds: seconds,
    last_message_path: params.output_last_message_file };
}
