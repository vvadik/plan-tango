import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configHome } from "../scripts/runtime-paths.mjs";
import { ndjson, probeCommand, ReviewerDiagnostic, reviewerErrorMessage, runProcess, textResult } from "./common.mjs";
import { qualified, reviewerVersion } from "./qualified.mjs";

const id = "agy";
export const agent = "plan-tango-agy-reviewer";
export const agentSource = new URL("../agents/" + agent + ".md", import.meta.url);

export function profileHome() {
  return path.join(configHome(), "profiles", "agy-reviewer");
}

export function probe() {
  return probeCommand(id);
}

export function schemaText(value) {
  const oneLine = text => typeof text === "string" && text.trim() && !/[\r\n]/.test(text);
  if (!value || !["ALLOW", "BLOCK", "INSUFFICIENT_CONTEXT"].includes(value.verdict) ||
      !oneLine(value.summary) || !Array.isArray(value.findings) ||
      (value.verdict === "BLOCK") !== (value.findings.length > 0)) throw new ReviewerDiagnostic("Invalid structured verdict");
  const findings = value.findings.map((finding, index) => {
    if (finding?.n !== index + 1 || !["critical", "major", "minor", "nit"].includes(finding.severity) ||
        ![finding.title, finding.location, finding.problem, finding.fix].every(oneLine)) {
      throw new ReviewerDiagnostic("Invalid structured finding");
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
  const failure = (reason, message) => ({ reviewer: id, verdict: "ERROR", reason, ...(message ? { message } : {}) });
  let scratch;
  try {
    const version = reviewerVersion(probe().version);
    if (!qualified(id, params.host, version)) return failure("reviewer_profile_unverified");
    if (params.thread_mode !== "fresh" || !params.settings?.model) return failure("invalid_reviewer_settings");
    const protocol = params.settings.output_protocol || "text-v1";
    if (!qualified(id, params.host, version, protocol)) return failure("unsupported_protocol");
    scratch = mkdtempSync(path.join(tmpdir(), "tango-agy-"));
    const settings = path.join(scratch, "settings.json");
    writeFileSync(settings, JSON.stringify({
      agentMode: "",
      toolPermission: "request-review",
      allowNonWorkspaceAccess: false,
      permissions: { deny: ["write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)"] },
    }), { mode: 0o600 });
    const args = [
      "--input-format", "stream-json", "--output-format", "stream-json",
      "--disable-slash-commands", "--sandbox", "--settings", settings,
      "--model", params.settings.model,
    ];
    if (protocol === "schema-v1") {
      args.push("--json-schema", fileURLToPath(new URL("../references/agy-verdict.schema.json", import.meta.url)));
    }
    if (params.settings.effort) args.push("--effort", params.settings.effort);
    const content = readFileSync(params.prompt_file, "utf8");
    const canonicalRoot = realpathSync(params.repo_root);
    let accepted;
    const result = await runProcess(id, args, {
      cwd: canonicalRoot,
      env: process.env,
      input: JSON.stringify({ event: "user", message: { content } }) + "\n",
      beforeInput(event) {
        if (event.event !== "init") throw new ReviewerDiagnostic("Missing startup event");
        const info = event.init;
        if (realpathSync(info.cwd) !== canonicalRoot || info.permission_mode !== "request-review" || !event.conversation_id) {
          throw new ReviewerDiagnostic("Unverified startup");
        }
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
  } catch (error) {
    return failure("agy_preflight_or_protocol_error", reviewerErrorMessage(error));
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}
