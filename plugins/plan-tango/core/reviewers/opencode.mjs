import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ndjson, probeCommand, ReviewerDiagnostic, reviewerErrorMessage, runProcess, tail, textResult } from "./common.mjs";
import { providerAuthEnv } from "./opencode-providers.mjs";
import { qualified, reviewerVersion } from "./qualified.mjs";

const id = "opencode";
const agent = "plan-tango-reviewer";
const allowedTools = ["read", "glob", "grep"];
const LIMIT_MS = 15000;
const RESPONSE_LIMIT = 4 * 1024 * 1024;
// Every readiness check is reported on its own. A found binary says nothing about
// loopback, the server, the catalog or the effective reviewer profile, and a listed
// model says nothing about the provider answering the request.
const STAGES = ["cli", "qualified", "auth", "bind", "server", "connect", "server_version", "catalog", "model", "profile", "provider_request", "server_stop"];
const denied = new Set(["EPERM", "EACCES"]);
const transient = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE"]);
// The only inherited variables. Everything else, including other providers' keys and
// every OPENCODE_* setting, stays out of the review server.
const inherited = /^(?:PATH|USER|LOGNAME|SHELL|TERM|LANG|LC_[A-Z]+|TZ|TMPDIR|TEMP|TMP|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|(?:https?|all|no)_proxy)$/i;
const proxy = /^(?:https?|all)_proxy$/i;
const permissions = Object.freeze([
  { action: "*", effect: "deny", resource: "*" },
  ...allowedTools.map(action => ({ action, effect: "allow", resource: "*" })),
  ...["*.env", "*.env.*", ".git/*"].map(resource => ({ action: "read", effect: "deny", resource })),
]);

const notChecked = () => Object.fromEntries(STAGES.map(stage => [stage, "not_checked"]));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function fail(checks, stage, reason, message) {
  checks[stage] = "fail";
  throw Object.assign(new ReviewerDiagnostic(message), { reason });
}

function failure(checks, stage, reason, message, detail) {
  if (stage && checks[stage] === "not_checked") checks[stage] = "fail";
  return { reviewer: id, verdict: "ERROR", reason, message, checks, ...(detail ? { detail } : {}) };
}

// Tool output quoted in a result: one plain line, bounded, without credentials.
export function diagnostic(text, max = 240) {
  const plain = String(text ?? "").replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/\s+/g, " ").trim()
    .replace(/(api[_-]?key|token|password|secret|authorization)(\s*[=:]\s*)(?:bearer\s+)?("[^"]*"|'[^']*'|\S+)/gi, "$1$2[redacted]");
  return plain.length > max ? plain.slice(0, max - 1) + "…" : plain;
}

function privateEnvironment(root, directory) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (inherited.test(key)) env[key] = value;
  }
  for (const kind of ["CONFIG", "DATA", "STATE", "CACHE"]) env["XDG_" + kind + "_HOME"] = path.join(root, kind.toLowerCase());
  return Object.assign(env, { HOME: root, PWD: directory, OPENCODE_CONFIG_PROJECT_DISABLE: "1" });
}

function clientEnvironment(env, password) {
  const client = Object.fromEntries(Object.entries(env).filter(([key]) => !proxy.test(key)));
  return { ...client, OPENCODE_PASSWORD: password, NO_PROXY: "127.0.0.1,localhost" };
}

function writeProfile(env) {
  const configDir = path.join(env.XDG_CONFIG_HOME, "opencode");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(configDir, "opencode.json"), JSON.stringify({
    agents: { [agent]: { mode: "primary", permissions } },
  }), { mode: 0o600 });
}

function cliProbe() {
  const root = mkdtempSync(path.join(tmpdir(), "tango-opencode-probe-"));
  try {
    return probeCommand(id, id, privateEnvironment(root, root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function authFor(provider) {
  const names = providerAuthEnv(provider);
  return { names, values: Object.fromEntries(names.filter(name => process.env[name]).map(name => [name, process.env[name]])) };
}

// Listen and connect once from this process. A sandbox that denies loopback fails
// here with the real error code, while OpenCode itself only reports an unused port.
function loopbackProbe() {
  return new Promise(resolve => {
    const listener = net.createServer();
    listener.once("error", error => resolve({ operation: "bind", code: error.code }));
    listener.listen(0, "127.0.0.1", () => {
      const socket = net.connect({ port: listener.address().port, host: "127.0.0.1" });
      const finish = code => {
        socket.destroy();
        listener.close(() => resolve(code ? { operation: "connect", code } : null));
      };
      socket.setTimeout(2000, () => finish("ETIMEDOUT"));
      socket.once("error", error => finish(error.code));
      socket.once("connect", () => finish(null));
    });
  });
}

function origin(line) {
  let url = null;
  try {
    url = new URL(JSON.parse(line).url);
  } catch {
    url = null;
  }
  if (!url || url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw Object.assign(new ReviewerDiagnostic("The OpenCode server reported an unexpected endpoint"), { reason: "opencode_server_failed" });
  }
  return url.origin;
}

function exitFailure(output) {
  const excerpt = diagnostic(output);
  if (/Failed to start server|ServeError|EADDRINUSE/.test(output)) {
    return Object.assign(new ReviewerDiagnostic("The OpenCode server could not listen on 127.0.0.1" +
      (excerpt ? " (" + excerpt + ")" : "") + ". This environment blocks the bind operation that the private review server needs."),
    { reason: "opencode_loopback_bind_denied" });
  }
  return Object.assign(new ReviewerDiagnostic("The OpenCode server exited before it was ready" + (excerpt ? " (" + excerpt + ")" : "")),
    { reason: "opencode_server_failed" });
}

// One private `opencode serve --stdio` per attempt. Its stdin is the ownership
// lease: EOF ends the server. Stop always waits for the exit.
function startServer(command, directory, env) {
  const password = randomBytes(32).toString("base64url");
  const group = process.platform !== "win32";
  const child = spawn(command, ["serve", "--stdio", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: directory,
    env: { ...env, OPENCODE_PASSWORD: password },
    stdio: ["pipe", "pipe", "pipe"],
    detached: group,
  });
  child.stdin.on("error", () => {});
  let exit, resolveReady, rejectReady, line = "", errors = "";
  const stdout = new StringDecoder("utf8");
  const stderr = new StringDecoder("utf8");
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  ready.catch(() => {});
  const closed = new Promise(resolve => {
    child.once("close", (code, signal) => { exit ||= { code, signal }; resolve(exit); });
    child.once("error", (error) => {
      exit ||= { error: error.code || error.message };
      rejectReady(new ReviewerDiagnostic("OpenCode could not start its server (" + (error.code || "spawn error") + ")"));
      resolve(exit);
    });
  });
  child.stdout.on("data", (chunk) => {
    line += stdout.write(chunk);
    const end = line.indexOf("\n");
    if (end === -1 && line.length <= 4096) return;
    child.stdout.removeAllListeners("data");
    child.stdout.resume();
    resolveReady(end === -1 ? null : line.slice(0, end));
  });
  child.stderr.on("data", (chunk) => { errors = tail(errors + stderr.write(chunk), 4096); });
  function signal(name) {
    try {
      if (group && child.pid) process.kill(-child.pid, name);
      else child.kill(name);
    } catch (error) {
      if (error.code !== "ESRCH") child.kill(name);
    }
  }
  const onExit = () => { if (!exit) signal("SIGKILL"); };
  process.on("exit", onExit);
  // Unref'd so that an already-stopped server never keeps the runner alive for the timeout.
  const wait = ms => new Promise(resolve => { setTimeout(resolve, ms).unref(); });
  return {
    password,
    async ready() {
      let timer;
      const outcome = await Promise.race([
        ready.then(value => ({ line: value }), error => ({ error })),
        closed.then(() => ({ exit })),
        new Promise(resolve => { timer = setTimeout(() => resolve({ timeout: true }), LIMIT_MS); }),
      ]);
      clearTimeout(timer);
      if (outcome.error) throw Object.assign(outcome.error, { reason: "opencode_server_failed" });
      if (outcome.line !== undefined) return origin(outcome.line);
      if (outcome.timeout) {
        throw Object.assign(new ReviewerDiagnostic("The OpenCode server did not report readiness within " + LIMIT_MS / 1000 + " seconds"),
          { reason: "opencode_server_timeout" });
      }
      throw exitFailure(errors + stderr.end());
    },
    async stop() {
      process.removeListener("exit", onExit);
      if (!exit) { child.stdin.end(); await Promise.race([closed, wait(3000)]); }
      if (!exit) { signal("SIGTERM"); await Promise.race([closed, wait(3000)]); }
      if (!exit) { signal("SIGKILL"); await Promise.race([closed, wait(3000)]); }
      return exit;
    },
  };
}

// Direct loopback HTTP with the lease password. A dedicated agent keeps the password
// and the catalog away from environment proxies.
function connect(endpoint, password, directory) {
  const { port } = new URL(endpoint);
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = (_, callback) => net.createConnection({ host: "127.0.0.1", port: Number(port) }, callback);
  return route => new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port: Number(port), path: route, agent, headers: {
      Authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64"),
      "x-opencode-directory": encodeURIComponent(directory),
    } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
        if (body.length > RESPONSE_LIMIT) req.destroy(new Error("response limit"));
      });
      res.on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    req.setTimeout(LIMIT_MS, () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", reject);
  });
}

async function get(api, route, checks, { stage, directory, retry = () => false, budgetMs = LIMIT_MS }) {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    let response;
    try {
      response = await api(route);
    } catch (error) {
      if (denied.has(error.code)) {
        fail(checks, "connect", "opencode_loopback_connect_denied", "This environment blocks the connect operation to the private OpenCode server (connect: " +
          error.code + "). Run the review where loopback is allowed or choose another reviewer.");
      }
      if (!transient.has(error.code) || Date.now() >= deadline) {
        fail(checks, "connect", "opencode_server_unreachable", "Could not reach the private OpenCode server at " + route + " (" + (error.code || "connection error") + ")");
      }
      await sleep(250);
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      fail(checks, "connect", "opencode_server_auth_failed", "The private OpenCode server rejected the review lease at " + route);
    }
    if (retry(response) && Date.now() < deadline) {
      await sleep(250);
      continue;
    }
    if (response.status !== 200) {
      const unknown = response.status === 404;
      fail(checks, stage, unknown ? "opencode_location_mismatch" : "opencode_server_failed", "The private OpenCode server answered " +
        response.status + " to " + route + (unknown ? ". It does not recognize the checkout " + directory : ""));
    }
    try {
      return JSON.parse(response.body);
    } catch {
      fail(checks, stage, "opencode_server_failed", "The private OpenCode server returned an unreadable response at " + route);
    }
  }
}

function listed(payload, route, directory, checks, stage) {
  if (payload?.location?.directory !== directory) {
    fail(checks, stage, "opencode_location_mismatch", "The private OpenCode server works in " +
      (diagnostic(payload?.location?.directory, 200) || "an unknown directory") + " instead of the confirmed checkout " + directory);
  }
  if (!Array.isArray(payload.data)) fail(checks, stage, "opencode_server_failed", "Unexpected " + route + " response from the private OpenCode server");
  return payload.data;
}

// Readiness on the same server that will receive the plan: reachable, same binary,
// same checkout, the route in the catalog and the read-only profile in effect.
async function verify({ api, version, directory, checks, model, variant }) {
  const info = await get(api, "/api/info", checks, { stage: "connect", directory, retry: response => response.status === 503 });
  checks.connect = "ok";
  if (reviewerVersion(info.version) !== version) {
    fail(checks, "server_version", "unsupported_version", "The server reports OpenCode " + diagnostic(info.version, 40) +
      ", but the selected binary is " + version + ". One binary has to answer for both the CLI and the server.");
  }
  checks.server_version = "ok";
  // model.list waits for the plugins to activate, so the agent list below is complete.
  const models = listed(await get(api, "/api/model", checks, { stage: "catalog", directory, retry: response => response.status === 503 }),
    "/api/model", directory, checks, "catalog");
  checks.catalog = "ok";
  if (model !== undefined) {
    const entry = models.find(item => item.providerID + "/" + item.id === model);
    if (!entry) {
      fail(checks, "model", "model_unavailable", "Route " + model + " is not in the catalog of the private review server. " +
        "It offers built-in providers whose credentials are present in this environment.");
    }
    if (variant && !(entry.variants || []).some(item => item.id === variant)) {
      fail(checks, "model", "variant_unavailable", "Route " + model + " offers no variant " + variant + ". Choose one of: " +
        ((entry.variants || []).map(item => item.id).join(", ") || "none") + ", or omit the variant.");
    }
    checks.model = "ok";
  }
  const agents = listed(await get(api, "/api/agent", checks, { stage: "profile", directory }), "/api/agent", directory, checks, "profile");
  const profile = agents.filter(item => item.name === agent && item.mode === "primary");
  if (profile.length !== 1) {
    fail(checks, "profile", "reviewer_profile_unverified", "The private OpenCode server lists " + profile.length + ' primary "' + agent + '" agents instead of one');
  }
  if (!reviewerPermissionsVerified(profile[0].permissions ?? profile[0].permission)) {
    fail(checks, "profile", "reviewer_profile_unverified", 'The effective permissions of "' + agent + '" on the private server are not the read-only review profile');
  }
  checks.profile = "ok";
}

async function withServer({ command, directory: checkout, checks, auth = {} }, action) {
  const directory = realpathSync(checkout);
  const root = mkdtempSync(path.join(tmpdir(), "tango-opencode-"));
  // The server authenticates the provider; the client only presents the lease password.
  const base = privateEnvironment(root, directory);
  writeProfile(base);
  const blocked = await loopbackProbe();
  if (blocked) {
    rmSync(root, { recursive: true, force: true });
    fail(checks, "bind", denied.has(blocked.code) ? "opencode_loopback_" + blocked.operation + "_denied" : "opencode_loopback_unavailable",
      "This environment blocks the " + blocked.operation + " operation on 127.0.0.1 (" + blocked.operation + ": " + blocked.code +
      "). The OpenCode review needs a private loopback server; run it where loopback is allowed or choose another reviewer.");
  }
  checks.bind = "ok";
  const server = startServer(command, directory, { ...base, ...auth });
  try {
    const endpoint = await server.ready();
    checks.server = "ok";
    return await action({ api: connect(endpoint, server.password, directory), origin: endpoint, directory, env: base, password: server.password });
  } catch (error) {
    if (checks.server !== "ok") checks.server = "fail";
    throw error;
  } finally {
    const exit = await server.stop();
    checks.server_stop = exit ? "ok" : "fail";
    try {
      if (realpathSync(path.dirname(root)) === realpathSync(tmpdir())) rmSync(root, { recursive: true, force: true });
    } catch {
      // A leftover private directory never outweighs the review result.
    }
  }
}

export async function probe({ directory: checkout } = {}) {
  const checks = notChecked();
  const cli = cliProbe();
  const version = reviewerVersion(cli.version);
  checks.cli = cli.ok && version ? "ok" : "fail";
  if (!cli.ok || !version || !checkout) return { ...cli, checks };
  try {
    await withServer({ command: cli.command, directory: checkout, checks }, server => verify({ ...server, version, checks }));
  } catch (error) {
    return { ...cli, checks, reason: error.reason || "opencode_server_unavailable", message: reviewerErrorMessage(error) };
  }
  return { ...cli, checks };
}

export async function catalog(checkout, query = "") {
  const checks = notChecked();
  const cli = cliProbe();
  const version = reviewerVersion(cli.version);
  if (!cli.ok || !version) fail(checks, "cli", "reviewer_cli_missing", diagnostic(cli.error) || "OpenCode did not report a version");
  checks.cli = "ok";
  return withServer({ command: cli.command, directory: checkout, checks }, async ({ api, directory }) => {
    const models = listed(await get(api, "/api/model", checks, { stage: "catalog", directory, retry: response => response.status === 503 }),
      "/api/model", directory, checks, "catalog");
    return models
      .map(model => ({ id: model.providerID + "/" + model.id, variants: (model.variants || []).map(variant => variant.id) }))
      .filter(model => model.id.toLowerCase().includes(query.toLowerCase()))
      .slice(0, 10);
  });
}

export function parseResponse(stdout) {
  const events = ndjson(stdout);
  const lastStep = events.filter(event => event.type === "step_finish").at(-1);
  const sessionId = lastStep?.sessionID;
  const messageId = lastStep?.part?.messageID;
  if (!sessionId || !messageId || lastStep.part.reason !== "stop") throw new ReviewerDiagnostic("OpenCode completion missing");
  for (const event of events) {
    if (event.sessionID !== sessionId) throw new ReviewerDiagnostic("Unexpected OpenCode session");
    if (event.type === "error") throw new ReviewerDiagnostic("OpenCode error event");
    if (event.type === "retry") throw new ReviewerDiagnostic("OpenCode retry event");
    if (event.type === "tool_use") {
      const tool = String(event.part?.tool || "unknown");
      const status = String(event.part?.state?.status || "unknown");
      if (!allowedTools.includes(tool)) throw new ReviewerDiagnostic("Disallowed OpenCode tool: " + tool);
      if (status !== "completed" && status !== "error") throw new ReviewerDiagnostic("Incomplete OpenCode tool: " + tool + " (" + status + ")");
    }
  }
  const parts = events.filter(event => event.type === "text" && event.part?.messageID === messageId);
  if (!parts.length || parts.some(event => event.part.sessionID !== sessionId || typeof event.part.text !== "string")) {
    throw new ReviewerDiagnostic("OpenCode answer missing");
  }
  return { text: parts.map(event => event.part.text).join(""), sessionId };
}

export function reviewerPermissionsVerified(rules) {
  if (!Array.isArray(rules)) return false;
  const denyIndex = rules.findLastIndex(rule =>
    rule.action === "*" && rule.resource === "*" && rule.effect === "deny");
  if (denyIndex < 0) return false;
  const effective = rules.slice(denyIndex + 1);
  return effective.every(rule => rule.effect === "deny" ||
    (rule.effect === "allow" && allowedTools.includes(rule.action))) &&
    allowedTools.every(action => effective.some(rule =>
      rule.action === action && rule.resource === "*" && rule.effect === "allow"));
}

function runMessages(stdout) {
  const messages = [];
  for (const line of String(stdout || "").split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event?.type === "error" && event.error?.message) messages.push(String(event.error.message));
    } catch {
      // Not an event line.
    }
  }
  return messages;
}

export function opencodeFailure(result) {
  if (result.reason) return result.reason;
  const diagnostics = result.stderr + "\n" + result.stdout;
  if (/Could not reach server/.test(diagnostics)) {
    return /\bEPERM\b|\bEACCES\b/.test(diagnostics) ? "opencode_loopback_connect_denied" : "opencode_server_unreachable";
  }
  if (/rejected the password|requires a password/.test(diagnostics)) return "opencode_server_auth_failed";
  if (/\b429\b|rate.?limit|insufficient[_ ]quota/i.test(diagnostics)) return "opencode_rate_limited";
  if (/\b401\b|unauthori[sz]ed|unauthenticated|invalid api key/i.test(diagnostics)) return "opencode_auth_unavailable";
  if (/permission.?denied|permission.?rejected/i.test(diagnostics)) return "opencode_permission_denied";
  return "opencode_nonzero_exit";
}

export async function run(params) {
  const checks = notChecked();
  const settings = params.settings || {};
  const [model = "", variant] = typeof settings.model === "string" ? settings.model.split("#") : [];
  const provider = model.split("/")[0];
  try {
    const cli = cliProbe();
    const version = reviewerVersion(cli.version);
    if (!cli.ok || !version) return failure(checks, "cli", "reviewer_cli_missing", diagnostic(cli.error) || "OpenCode did not report a version");
    checks.cli = "ok";
    if (!qualified(id, params.host, version)) {
      return failure(checks, "qualified", "reviewer_profile_unverified", "OpenCode " + version + " is not a qualified reviewer for host " + params.host + " on " + process.platform);
    }
    checks.qualified = "ok";
    if (params.thread_mode !== "fresh" || !provider || !model.slice(provider.length + 1) || variant === "") {
      return failure(checks, null, "invalid_reviewer_settings", "The OpenCode review needs thread_mode fresh and a provider/model[#variant] route");
    }
    const auth = authFor(provider);
    if (!Object.keys(auth.values).length) {
      return failure(checks, "auth", "opencode_auth_unavailable", 'No credentials for provider "' + provider + '" in this environment (expects ' +
        auth.names.join(" or ") + "). The review profile does not use saved OpenCode logins or other providers' keys.");
    }
    checks.auth = "ok";
    return await withServer({ command: cli.command, directory: params.repo_root, checks, auth: auth.values }, async (server) => {
      await verify({ ...server, version, checks, model, variant });
      // The plan leaves this process only after every check above passed.
      const result = await runProcess(cli.command, ["run", "--server", server.origin, "--archived", "--format", "json", "--agent", agent, "--model", settings.model], {
        cwd: server.directory,
        env: clientEnvironment(server.env, server.password),
        input: readFileSync(params.prompt_file, "utf8"),
      });
      if (result.reason || result.exit_code !== 0) {
        const [message] = runMessages(result.stdout);
        const detail = diagnostic(result.stderr, 300);
        return failure(checks, "provider_request", opencodeFailure(result), diagnostic(message, 300) || detail ||
          (result.reason ? "The OpenCode run was stopped (" + result.reason + ")" : "The OpenCode run ended before a verdict"), detail);
      }
      checks.provider_request = "ok";
      let answer;
      try {
        answer = parseResponse(result.stdout);
      } catch (error) {
        return failure(checks, null, "opencode_protocol_error", reviewerErrorMessage(error));
      }
      return { ...await textResult(id, params, answer.text, answer.sessionId, result.seconds), checks };
    });
  } catch (error) {
    return failure(checks, null, error.reason || "opencode_preflight_or_protocol_error", reviewerErrorMessage(error));
  }
}
