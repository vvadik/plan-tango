import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ndjson, probeCommand, ReviewerDiagnostic, reviewerErrorMessage, runProcess, textResult } from "./common.mjs";
import { qualified, reviewerVersion } from "./qualified.mjs";

const id = "opencode";
const agent = "plan-tango-reviewer";
const allowedTools = ["read", "glob", "grep"];

function tempConfig(root) {
  const configDir = path.join(root, "opencode");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const permissions = [
    { action: "*", effect: "deny", resource: "*" },
    ...allowedTools.map(action => ({ action, effect: "allow", resource: "*" })),
    ...["*.env", "*.env.*", ".git/*"].map(resource => ({ action: "read", effect: "deny", resource })),
  ];
  writeFileSync(path.join(configDir, "opencode.json"), JSON.stringify({
    agents: { [agent]: { mode: "primary", permissions } },
  }), { mode: 0o600 });
  return {
    ...process.env,
    XDG_CONFIG_HOME: root,
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
  };
}

export function probe() {
  const root = mkdtempSync(path.join(tmpdir(), "tango-opencode-probe-"));
  try {
    const env = { ...process.env, HOME: root };
    for (const kind of ["CONFIG", "DATA", "STATE", "CACHE"]) env["XDG_" + kind + "_HOME"] = path.join(root, kind.toLowerCase());
    return probeCommand(id, id, env);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function catalog(directory, query = "") {
  const result = await runProcess(id, ["api", "--standalone", "model.list"], {
    cwd: directory,
    env: { ...process.env, PWD: directory },
    timeoutMs: 30000,
  });
  if (result.exit_code !== 0) throw new ReviewerDiagnostic("OpenCode model catalog failed");
  const payload = JSON.parse(result.stdout);
  if (!Array.isArray(payload.data)) throw new ReviewerDiagnostic("Invalid OpenCode catalog");
  return payload.data
    .map(model => ({
      id: model.providerID + "/" + model.id,
      variants: (model.variants || []).map(variant => variant.id),
    }))
    .filter(model => model.id.toLowerCase().includes(query.toLowerCase()))
    .slice(0, 10);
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

export function opencodeFailure(result) {
  if (result.reason) return result.reason;
  const diagnostics = result.stderr + "\n" + result.stdout;
  if (/\b429\b|rate.?limit|insufficient[_ ]quota/i.test(diagnostics)) return "opencode_rate_limited";
  if (/\b401\b|unauthenticated|invalid api key/i.test(diagnostics)) return "opencode_auth_unavailable";
  if (/permission.?denied|permission.?rejected/i.test(diagnostics)) return "opencode_permission_denied";
  return "opencode_nonzero_exit";
}

export async function run(params) {
  const failure = (reason, message) => ({ reviewer: id, verdict: "ERROR", reason, ...(message ? { message } : {}) });
  let root;
  try {
    const version = reviewerVersion(probe().version);
    if (!qualified(id, params.host, version)) return failure("reviewer_profile_unverified");
    if (params.thread_mode !== "fresh" || !params.settings?.model) return failure("invalid_reviewer_settings");
    root = mkdtempSync(path.join(tmpdir(), "tango-opencode-cfg-"));
    const env = { ...tempConfig(root), PWD: params.repo_root };
    const result = await runProcess(id, [
      "run", "--standalone", "--archived", "--format", "json",
      "--agent", agent, "--model", params.settings.model,
    ], {
      cwd: params.repo_root,
      env,
      input: readFileSync(params.prompt_file, "utf8"),
    });
    if (result.exit_code !== 0) return failure(opencodeFailure(result));
    const { text, sessionId } = parseResponse(result.stdout);
    return textResult(id, params, text, sessionId, result.seconds);
  } catch (error) {
    return failure("opencode_preflight_or_protocol_error", reviewerErrorMessage(error));
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
}
