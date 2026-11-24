import { readFileSync, realpathSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configHome } from "../scripts/runtime-paths.mjs";
import { ndjson, probeCommand, runProcess, textResult } from "./common.mjs";
import { qualified } from "./qualified.mjs";

const id = "agy";
export const agent = "plan-tango-agy-reviewer";
export const agentSource = new URL("../agents/" + agent + ".md", import.meta.url);

export function profileHome() {
  return path.join(configHome(), "profiles", "agy-reviewer");
}

export function profileEnv() {
  const home = profileHome();
  const keys = ["PATH", "LANG", "LC_ALL", "TERM", "USER", "LOGNAME", "TMPDIR", "HTTP_PROXY",
    "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"];
  return { ...Object.fromEntries(keys.filter(key => process.env[key]).map(key => [key, process.env[key]])),
    HOME: home, XDG_CONFIG_HOME: path.join(home, "config"), XDG_DATA_HOME: path.join(home, "data"),
    XDG_CACHE_HOME: path.join(home, "cache"), XDG_STATE_HOME: path.join(home, "state") };
}

export function verifyProfile() {
  const agentPath = path.join(profileHome(), ".gemini", "config", "agents", agent + ".md");
  return readFileSync(realpathSync(agentPath), "utf8") === readFileSync(agentSource, "utf8");
}

export function probe() {
  return probeCommand(id);
}

export function schemaText(value) {
  const oneLine = text => typeof text === "string" && text.trim() && !/[\r\n]/.test(text);
  if (!value || !["ALLOW", "BLOCK", "INSUFFICIENT_CONTEXT"].includes(value.verdict) ||
      !oneLine(value.summary) || !Array.isArray(value.findings) ||
      (value.verdict === "BLOCK") !== (value.findings.length > 0)) throw new Error("Invalid structured verdict");
  const findings = value.findings.map((finding, index) => {
    if (finding?.n !== index + 1 || !["critical", "major", "minor", "nit"].includes(finding.severity) ||
        ![finding.title, finding.location, finding.problem, finding.fix].every(oneLine)) {
      throw new Error("Invalid structured finding");
    }
    return [
      finding.n + ". [SEVERITY: " + finding.severity + "] " + finding.title,
      "   File/section: " + finding.location,
      "   Problem: " + finding.problem,
      "   Suggested fix: " + finding.fix,
    ].join("\n");
  });
  return [value.verdict + ": " + value.summary, ...findings].join("\n\n");
}

export async function run(params) {
  const failure = reason => ({ reviewer: id, verdict: "ERROR", reason });
  const version = probe().version?.match(/\b\d+\.\d+\.\d+\b/)?.[0];
  if (!qualified(id, params.host, version)) return failure("reviewer_profile_unverified");
  if (params.thread_mode !== "fresh" || !params.settings?.model) return failure("invalid_reviewer_settings");
  const protocol = params.settings.output_protocol || "text-v1";
  if (!qualified(id, params.host, version, protocol)) return failure("unsupported_protocol");
  let scratch;
  try {
    if (!verifyProfile()) return failure("reviewer_profile_unverified");
    const env = profileEnv();
    mkdirSync(env.HOME, { recursive: true, mode: 0o700 });
    scratch = mkdtempSync(path.join(env.HOME, "run-"));
    const settings = path.join(scratch, "settings.json");
    writeFileSync(settings, JSON.stringify({
      agentMode: "", toolPermission: "request-review", allowNonWorkspaceAccess: false,
      permissions: { deny: ["write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)"] },
    }), { mode: 0o600 });
    const args = ["--agent", agent, "--input-format", "stream-json", "--output-format", "stream-json",
      "--disable-slash-commands", "--sandbox", "--settings", settings, "--model", params.settings.model];
    if (protocol === "schema-v1") args.push("--json-schema",
      fileURLToPath(new URL("../references/agy-verdict.schema.json", import.meta.url)));
    if (params.settings.effort) args.push("--effort", params.settings.effort);
    const content = readFileSync(params.prompt_file, "utf8");
    let accepted;
    const result = await runProcess(id, args, {
      cwd: scratch, env, input: JSON.stringify({ event: "user", message: { content } }) + "\n",
      beforeInput(event) {
        if (event.event !== "init") throw new Error("Missing startup event");
        const info = event.init;
        if (realpathSync(info.cwd) !== realpathSync(scratch) || info.permission_mode !== "request-review" ||
            !Array.isArray(info.tools) || info.tools.length || !event.conversation_id) throw new Error("Unverified startup");
        accepted = event.conversation_id;
        return true;
      },
    });
    if (!accepted || result.exit_code !== 0) return failure(result.reason || "agy_nonzero_exit");
    const events = ndjson(result.stdout);
    const final = events.filter(event => event.event === "result");
    if (events.filter(event => event.event === "init").length !== 1 || final.length !== 1 ||
        final[0] !== events.at(-1) || final[0].result?.conversation_id !== accepted ||
        final[0].result?.status !== "SUCCESS") return failure("agy_invalid_output");
    let answer;
    try {
      answer = protocol === "schema-v1" ? schemaText(final[0].result.structured_output) : final[0].result.response;
    } catch {
      return { reviewer: id, verdict: "MALFORMED", reason: "agy_invalid_schema" };
    }
    if (typeof answer !== "string") return failure("agy_invalid_output");
    if (/^\s*INSUFFICIENT_CONTEXT:/i.test(answer)) return failure("insufficient_context");
    return textResult(id, params, answer, accepted, result.seconds);
  } catch {
    return failure("agy_preflight_or_protocol_error");
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}
