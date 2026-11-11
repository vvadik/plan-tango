import { spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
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

export function runProcess(command, args, { cwd, input = "", env = process.env } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ spawn_error: String(error), exit_code: -1, stdout: "", stderr: "", seconds: 0 });
      return;
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timeoutMs = Number(process.env.PLAN_TANGO_REVIEW_TIMEOUT_MS || 0);
    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, timeoutMs) : null;
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      resolve({ spawn_error: String(error), exit_code: -1, stdout, stderr, seconds: (Date.now() - started) / 1000 });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolve({
        exit_code: code,
        stdout,
        stderr: timedOut ? `${stderr}\nReview timed out after ${timeoutMs}ms` : stderr,
        timed_out: timedOut,
        seconds: Number(((Date.now() - started) / 1000).toFixed(2)),
      });
    });
    try {
      child.stdin.end(input, "utf8");
    } catch (error) {
      if (timer) clearTimeout(timer);
      child.kill("SIGTERM");
      resolve({ spawn_error: String(error), exit_code: -1, stdout, stderr, seconds: 0 });
    }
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

export function probeCommand(id, command = id) {
  const result = spawnSync(command, ["--version"], {
    encoding: "utf8",
    shell: process.platform === "win32",
    windowsHide: true,
  });
  const version = (result.stdout || "").trim();
  return {
    ok: result.status === 0 && Boolean(version),
    reviewer: id,
    command,
    version: version || null,
    error: result.status === 0 && version ? null : (result.stderr || result.error?.message || `${command} --version failed`).trim(),
  };
}
