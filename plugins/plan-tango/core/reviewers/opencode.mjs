import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { ndjson, probeCommand, runProcess, textResult } from "./common.mjs";
import { qualified } from "./qualified.mjs";

const id = "opencode";
const agent = "plan-tango-reviewer";

function environment(root) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OPENCODE_")));
  for (const kind of ["CONFIG", "DATA", "STATE", "CACHE"]) env["XDG_" + kind + "_HOME"] = path.join(root, kind.toLowerCase());
  env.OPENCODE_CONFIG_PROJECT_DISABLE = "1";
  return env;
}

export function probe() {
  const root = mkdtempSync(path.join(tmpdir(), "tango-opencode-"));
  try {
    return probeCommand(id, id, environment(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function request(url, endpoint, password, directory) {
  return new Promise((resolve, reject) => {
    const req = http.get(new URL(endpoint, url), { agent: false, headers: {
      Authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64"),
      "x-opencode-directory": encodeURIComponent(directory),
    } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error("OpenCode API status " + res.statusCode));
        return;
      }
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => {
        body += chunk;
        if (body.length > 4 * 1024 * 1024) req.destroy(new Error("OpenCode API output limit"));
      });
      res.on("error", reject);
      res.on("end", () => {
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error("OpenCode API timeout")), 15000);
    req.on("close", () => clearTimeout(timer));
    req.on("error", reject);
  });
}

async function withServer(directory, action) {
  const root = mkdtempSync(path.join(tmpdir(), "tango-opencode-"));
  const password = randomBytes(32).toString("base64url");
  const env = environment(root);
  const configDir = path.join(env.XDG_CONFIG_HOME, "opencode");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const permissions = [
    { action: "*", effect: "deny", resource: "*" },
    ...["read", "glob", "grep"].map(action => ({ action, effect: "allow", resource: "*" })),
  ];
  writeFileSync(path.join(configDir, "opencode.json"), JSON.stringify({
    agents: { [agent]: { mode: "primary", permissions } },
  }), { mode: 0o600 });
  env.PWD = directory;
  env.OPENCODE_PASSWORD = password;
  for (const key of Object.keys(process.env)) {
    if (/^OPENCODE_(API_KEY|GO_API_KEY)$/.test(key)) env[key] = process.env[key];
  }
  const server = spawn(id, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: directory, env, stdio: ["pipe", "pipe", "ignore"], detached: true,
  });
  server.stdin.on("error", () => {});
  const done = new Promise(resolve => { server.once("close", resolve); server.once("error", resolve); });
  const lines = createInterface({ input: server.stdout });
  let timer;
  try {
    const ready = await Promise.race([
      new Promise(resolve => lines.once("line", resolve)),
      done.then(() => { throw new Error("OpenCode exited before readiness"); }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("OpenCode readiness timeout")), 15000); }),
    ]);
    clearTimeout(timer);
    if (ready.length > 4096) throw new Error("Invalid OpenCode readiness");
    const url = new URL(JSON.parse(ready).url);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
        url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("Invalid OpenCode endpoint");
    const clientEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
      !/(?:^|_)proxy$/i.test(key) && !/API_KEY/i.test(key) && key !== "NODE_USE_ENV_PROXY"));
    return await action((endpoint) => request(url, endpoint, password, directory), url.origin, clientEnv);
  } finally {
    clearTimeout(timer);
    server.stdin.end();
    const killer = setTimeout(() => {
      try { if (server.pid) process.kill(-server.pid, "SIGKILL"); } catch (error) {
        if (error.code !== "ESRCH") server.kill("SIGKILL");
      }
    }, 3000);
    await done;
    clearTimeout(killer);
    lines.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function routes(payload, directory) {
  if (payload.location?.directory !== directory || !Array.isArray(payload.data)) throw new Error("OpenCode catalog location mismatch");
  return payload.data.map(model => ({
    id: model.providerID + "/" + model.id,
    variants: (model.variants || []).map(variant => variant.id),
  }));
}

export async function catalog(directory, query = "") {
  return withServer(directory, async requestApi => routes(await requestApi("/api/model"), directory)
    .filter(model => model.id.toLowerCase().includes(query.toLowerCase())).slice(0, 10));
}

export function parseResponse(stdout) {
  const events = ndjson(stdout);
  const lastStep = events.filter(event => event.type === "step_finish").at(-1);
  const sessionId = lastStep?.sessionID;
  const messageId = lastStep?.part?.messageID;
  if (!sessionId || !messageId || lastStep.part.reason !== "stop") throw new Error("OpenCode completion missing");
  if (events.some(event => event.sessionID !== sessionId || event.type === "error" || event.type === "retry" ||
      (event.type === "tool_use" && (event.part?.state?.status !== "completed" ||
        !["read", "glob", "grep"].includes(event.part.tool))))) throw new Error("Unexpected OpenCode event");
  const parts = events.filter(event => event.type === "text" && event.part?.messageID === messageId);
  if (!parts.length || parts.some(event => event.part.sessionID !== sessionId || typeof event.part.text !== "string")) {
    throw new Error("OpenCode answer missing");
  }
  return { text: parts.map(event => event.part.text).join(""), sessionId };
}

export async function run(params) {
  const failure = reason => ({ reviewer: id, verdict: "ERROR", reason });
  const version = probe().version?.match(/\b\d+\.\d+\.\d+\b/)?.[0];
  if (!qualified(id, params.host, version)) return failure("reviewer_profile_unverified");
  if (params.thread_mode !== "fresh" || !params.settings?.model) return failure("invalid_reviewer_settings");
  try {
    return await withServer(params.repo_root, async (api, url, env) => {
      const info = await api("/api/info");
      if (info.version !== version) return failure("unsupported_version");
      const models = routes(await api("/api/model"), params.repo_root);
      const [route, variant] = params.settings.model.split("#");
      if (!models.some(model => model.id === route && (!variant || model.variants.includes(variant)))) return failure("model_unavailable");
      const agents = await api("/api/agent");
      if (agents.location?.directory !== params.repo_root ||
          agents.data?.filter(item => item.name === agent && item.mode === "primary").length !== 1) return failure("reviewer_profile_unverified");
      const result = await runProcess(id, ["run", "--server", url, "--archived", "--format", "json",
        "--agent", agent, "--model", params.settings.model], { cwd: params.repo_root, env, input: readFileSync(params.prompt_file, "utf8") });
      if (result.exit_code !== 0) return failure(result.reason || "opencode_nonzero_exit");
      const { text, sessionId } = parseResponse(result.stdout);
      return textResult(id, params, text, sessionId, result.seconds);
    });
  } catch {
    return failure("opencode_preflight_or_protocol_error");
  }
}
