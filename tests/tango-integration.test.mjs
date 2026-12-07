import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const scripts = path.join(repoRoot, "plugins", "plan-tango", "core", "scripts");
const before = "# Fixture plan\n\n## Steps\n\nThis plan contains enough detail to exercise Markdown validation and to test that edits are limited to the approved section. It uses only synthetic data.\n\n## Acceptance\n\nKeep this section unchanged.\n";

function fixture(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "tango-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, "repo");
  mkdirSync(checkout);
  const plan = path.join(checkout, "план test.md");
  writeFileSync(plan, before);
  const env = { ...process.env, PLAN_TANGO_HOME: path.join(root, "runtime"), PATH: root + path.delimiter + process.env.PATH };
  const call = (name, ...args) => {
    const result = spawnSync(process.execPath, [path.join(scripts, name + ".mjs"), ...args], { env, encoding: "utf8" });
    assert.ok(result.stdout, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { root, checkout, plan, call, env };
}

test("grouped workflow rejects an out-of-scope edit and completes one BLOCK and ALLOW", t => {
  const { root, checkout, plan, call } = fixture(t);
  const fake = path.join(root, "codex");
  const block = "BLOCK: Fix one issue.\n\n1. [SEVERITY: major] Add verification\n   File/section: Steps\n   Problem: Verification is missing.\n   Suggested fix: Add verification.";
  const event = (answer) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } });
  writeFileSync(fake, [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then echo "codex-cli 0.172.0"; exit; fi',
    'body=$(cat)',
    'printf "%s\\n" \'{"type":"thread.started","thread_id":"thread"}\'',
    'case "$body" in',
    "*'Added verification'*) printf '%s\\n' '" + event("ALLOW: Ready.") + "';;",
    "*) printf '%s\\n' '" + event(block) + "';;",
    "esac",
  ].join("\n"));
  chmodSync(fake, 0o700);
  const setup = call("stages", "setup", "--host", "agy", "--reviewer", "codex", "--repo-root", checkout, "--plan-arg", plan);
  assert.equal(setup.ok, true, JSON.stringify(setup));
  const args = ["--plan", plan, "--session", setup.lock_session_id];
  const review = call("stages", "review", ...args);
  assert.equal(review.status, "edit_required", JSON.stringify(review));
  assert.equal(call("stages", "review", ...args).reason, "pending_edit_requires_finalize");
  const id = review.edits[0].hash;
  writeFileSync(plan, before.replace("Keep this section unchanged.", "Changed out of scope."));
  assert.equal(call("stages", "finalize", ...args, "--applied", id).reason, "unexpected_plan_diff");
  writeFileSync(plan, before.replace("## Acceptance", "Added verification.\n\n## Acceptance"));
  assert.equal(call("stages", "finalize", ...args, "--applied", id).status, "continue");
  assert.equal(call("stages", "review", ...args).status, "converged");
  assert.deepEqual(readdirSync(checkout), [path.basename(plan)]);
  const state = JSON.parse(readFileSync(setup.state_path, "utf8"));
  assert.equal(state.reviewer_session_id, "thread");
  assert.equal(state.iter, 2);
  assert.equal(state.last_verdict, "ALLOW");
  assert.deepEqual(state.findings_history.map(hashes => hashes.length), [1, 0]);
  assert.equal(existsSync(setup.workspace_path), false);
  assert.equal(call("lock", "inspect", "--plan", plan).present, false);
});

for (const [status, cli] of [
  ["converged-with-polish", {}],
  ["converged-lenient", { lenient: true, severity_aware: false }],
]) {
  test(`${status} commits deduplicated advisories and cleans the workspace`, t => {
    const { root, checkout, plan, call } = fixture(t);
    const finding = " [SEVERITY: minor] Clarify wording\n   File/section: Steps\n   Problem: One sentence is unclear.\n   Suggested fix: Split the sentence.";
    const answer = "BLOCK: Polish.\n\n1." + finding + "\n\n2." + finding;
    const event = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } });
    writeFileSync(path.join(root, "codex"), [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo "codex-cli 0.172.0"; exit; fi',
      'cat >/dev/null',
      `printf '%s\\n' '${event}'`,
    ].join("\n"), { mode: 0o700 });
    const setup = call("stages", "setup", "--host", "agy", "--reviewer", "codex", "--repo-root", checkout,
      "--plan-arg", plan, "--cli", JSON.stringify(cli));
    assert.equal(setup.ok, true, JSON.stringify(setup));
    assert.equal(existsSync(setup.workspace_path), true);
    const result = call("stages", "review", "--plan", plan, "--session", setup.lock_session_id);
    assert.equal(result.status, status, JSON.stringify(result));
    const state = JSON.parse(readFileSync(setup.state_path, "utf8"));
    assert.equal(state.iter, 1);
    assert.equal(state.last_verdict, "BLOCK");
    assert.ok(state.polish_only_terminal);
    assert.deepEqual(state.polish_advisory.map(item => item.title), ["Clarify wording"]);
    assert.deepEqual(state.findings_history, [[state.polish_advisory[0].hash]]);
    const ledger = JSON.parse(readFileSync(path.join(path.dirname(setup.state_path), "ledger.json"), "utf8"));
    assert.equal(ledger.final_status, status);
    assert.equal(ledger.iterations[0].entries[0].action, "advisory");
    assert.equal(readFileSync(plan, "utf8"), before);
    assert.equal(existsSync(setup.workspace_path), false);
    assert.equal(call("lock", "inspect", "--plan", plan).present, false);
  });
}

test("invalid staging JSON is removed only for a verified staging file", t => {
  const { root, call } = fixture(t);
  const staging = path.join(root, "staging");
  mkdirSync(staging);
  const invalid = path.join(staging, "invalid.json");
  writeFileSync(invalid, "{", { mode: 0o600 });
  const setup = file => call("stages", "setup", "--input-file", file, "--staging-root", staging);
  assert.equal(setup(invalid).reason, "invalid_staging_json");
  assert.equal(existsSync(invalid), false);

  const outside = path.join(root, "outside.json");
  writeFileSync(outside, "{", { mode: 0o600 });
  assert.equal(setup(outside).reason, "invalid_staging_path");
  const symlink = path.join(staging, "symlink.json");
  symlinkSync(outside, symlink);
  assert.equal(setup(symlink).ok, false);
  assert.equal(existsSync(symlink), true);
  assert.equal(existsSync(outside), true);
  const unsafe = path.join(staging, "unsafe.json");
  writeFileSync(unsafe, "{");
  chmodSync(unsafe, 0o644);
  assert.equal(setup(unsafe).reason, "unsafe_staging_file");
  assert.equal(existsSync(unsafe), true);
});

test("lock reclaims dead local guards and preserves a live guard", t => {
  const { plan, call } = fixture(t);
  const args = ["--plan", plan];
  const { guard_path: guard } = call("lock", "inspect", ...args);
  const exited = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(exited.status, 0);
  assert.throws(() => process.kill(exited.pid, 0), { code: "ESRCH" });
  const stamp = (pid, nonce) => JSON.stringify({ host: hostname(), pid, nonce });
  mkdirSync(path.dirname(guard), { recursive: true });
  writeFileSync(guard, stamp(exited.pid, "original"));
  writeFileSync(guard + ".reclaim", stamp(exited.pid, "reclaimer"));
  const acquired = call("lock", "acquire", ...args);
  assert.ok(acquired.ok, JSON.stringify(acquired));
  assert.equal(existsSync(guard), false);
  assert.equal(existsSync(guard + ".reclaim"), false);

  const live = stamp(process.pid, "live");
  writeFileSync(guard, live);
  const release = ["release", ...args, "--session", acquired.session_id];
  assert.equal(call("lock", ...release).reason, "lock_busy");
  assert.equal(readFileSync(guard, "utf8"), live);
  writeFileSync(guard, stamp(exited.pid, "later"));
  assert.equal(call("lock", ...release).released, true);
  assert.equal(existsSync(guard), false);
});

test("Codex resolves the PATH binary and preserves reviewer_timeout", t => {
  const { checkout, root, env, call } = fixture(t);
  writeFileSync(path.join(root, "codex"), "#!/bin/sh\nexec /bin/sleep 10\n", { mode: 0o700 });
  writeFileSync(path.join(root, "which"), "#!/bin/sh\nprintf '/usr/bin/false\\n'\n", { mode: 0o700 });
  const prompt = path.join(root, "prompt.txt");
  writeFileSync(prompt, "Review this fixture.");
  const params = path.join(root, "params.json");
  writeFileSync(params, JSON.stringify({ host: "agy", repo_root: checkout, prompt_file: prompt,
    output_last_message_file: path.join(root, "output.txt"), thread_mode: "fresh", settings: { effort: "high" } }));
  env.PLAN_TANGO_REVIEW_TIMEOUT_MS = "250";
  const result = call("run-review", "--reviewer", "codex", params);
  assert.equal(result.verdict, "ERROR");
  assert.equal(result.reason, "reviewer_timeout");
});

test("CLI final_check_flag is subject to the final_check setting constraint", t => {
  const { call } = fixture(t);
  const merge = cli => call("load-config", "--merge", "--cli", JSON.stringify(cli));
  const rejected = merge({ final_check_flag: true });
  assert.equal(rejected.error, "final_check_unsupported");
  assert.equal(rejected.field, "final_check");
  assert.equal(rejected.source, "cli");
  assert.equal(merge({ final_check_flag: false }).merged.final_check, "never");
});

test("explicit offline recovery fences the previous token and live job", t => {
  const { plan, call } = fixture(t);
  const args = ["--plan", plan];
  const old = call("lock", "acquire", ...args);
  assert.ok(old.ok);
  assert.equal(call("lock", "acquire", ...args).reason, "lock_owner_unverified");
  assert.ok(call("lock", "job-start", ...args, "--session", old.session_id, "--pid", String(process.pid)).ok);
  const recover = () => {
    const lock = call("lock", "inspect", ...args);
    return call("lock", "recover", ...args, "--expected-run-id", lock.payload.run_id,
      "--expected-generation", lock.generation, "--confirm-offline");
  };
  assert.equal(recover().reason, "lock_owner_alive");
  assert.ok(call("lock", "job-end", ...args, "--session", old.session_id, "--pid", String(process.pid)).ok);
  const fresh = recover();
  assert.ok(fresh.ok);
  assert.equal(call("lock", "release", ...args, "--session", old.session_id).reason, "session_mismatch");
  assert.ok(call("lock", "release", ...args, "--session", fresh.session_id).ok);
});

test("OpenCode accepts only the final completed message from its own session", async () => {
  const { parseResponse } = await import("../plugins/plan-tango/core/reviewers/opencode.mjs");
  const event = (type, part) => ({ type, sessionID: "s", part: { sessionID: "s", ...part } });
  const render = (events) => events.map(item => JSON.stringify(item)).join("\n");
  const events = [
    event("text", { messageID: "old", text: "ALLOW: Early text." }),
    event("text", { messageID: "last", text: "ALLOW: " }),
    event("text", { messageID: "last", text: "Готово." }),
    event("step_finish", { messageID: "last", reason: "stop" }),
  ];
  assert.deepEqual(parseResponse(render(events)), { text: "ALLOW: Готово.", sessionId: "s" });
  assert.deepEqual(parseResponse(render([event("tool_use", { tool: "read", state: { status: "error" } }), ...events])), { text: "ALLOW: Готово.", sessionId: "s" });
  assert.throws(() => parseResponse(render(events.slice(0, -1))));
  assert.throws(() => parseResponse(render([...events, event("error")])));
  assert.throws(() => parseResponse(render([...events, event("tool_use", { tool: "read", state: { status: "running" } })])));
  assert.throws(() => parseResponse(render([...events, event("tool_use", { tool: "shell", state: { status: "completed" } })])));
});

test("agy schema validates verdict and finding invariants", async () => {
  const { schemaText } = await import("../plugins/plan-tango/core/reviewers/agy.mjs");
  const finding = { n: 1, severity: "major", title: "Test", location: "Steps", problem: "Missing test", fix: "Add test" };
  assert.equal(schemaText({ verdict: "ALLOW", summary: "Готово.", findings: [] }), "ALLOW: Готово.");
  assert.match(schemaText({ verdict: "BLOCK", summary: "Fix.", findings: [finding] }), /1\. \[SEVERITY: major\]/);
  assert.throws(() => schemaText({ verdict: "ALLOW", summary: "Invalid.", findings: [finding] }));
  assert.throws(() => schemaText({ verdict: "BLOCK", summary: "Invalid.", findings: [{ ...finding, n: 2 }] }));
});

test("reviewer exception diagnostics omit untrusted messages", async () => {
  const { ReviewerDiagnostic, reviewerErrorMessage } = await import("../plugins/plan-tango/core/reviewers/common.mjs");
  assert.equal(reviewerErrorMessage(new ReviewerDiagnostic("OpenCode completion missing")), "OpenCode completion missing");
  assert.equal(reviewerErrorMessage(new SyntaxError("OPENCODE_PASSWORD=synthetic")), "Reviewer returned invalid JSON");
  const missing = Object.assign(new Error("ENOENT /path/synthetic-secret"), { code: "ENOENT" });
  assert.equal(reviewerErrorMessage(missing), "Required file or executable is missing");
});

test("OpenCode refuses profiles with missing baseline deny or a writable override", async () => {
  const { reviewerPermissionsVerified } = await import("../plugins/plan-tango/core/reviewers/opencode.mjs");
  const deny = { action: "*", resource: "*", effect: "deny" };
  const readOnly = ["read", "glob", "grep"].map(action => ({ action, resource: "*", effect: "allow" }));
  assert.ok(reviewerPermissionsVerified([deny, ...readOnly]));
  assert.equal(reviewerPermissionsVerified(readOnly), false);
  assert.equal(reviewerPermissionsVerified([deny, ...readOnly, { action: "edit", resource: "*", effect: "allow" }]), false);
  assert.equal(reviewerPermissionsVerified([deny, ...readOnly, { action: "*", resource: "*", effect: "ask" }]), false);
});

test("OpenCode maps provider failures without exposing raw diagnostics", async () => {
  const { opencodeFailure } = await import("../plugins/plan-tango/core/reviewers/opencode.mjs");
  assert.equal(opencodeFailure({ stdout: '{"error":"rate_limit"}', stderr: "" }), "opencode_rate_limited");
  assert.equal(opencodeFailure({ stdout: "", stderr: "The upstream returned 401" }), "opencode_auth_unavailable");
  assert.equal(opencodeFailure({ stdout: "", stderr: "Permission denied" }), "opencode_permission_denied");
  assert.equal(opencodeFailure({ reason: "reviewer_timeout", stdout: "", stderr: "" }), "reviewer_timeout");
});

test("reviewer versions support underlying CLI formats without accepting prereleases", async () => {
  const { reviewerVersion } = await import("../plugins/plan-tango/core/reviewers/qualified.mjs");
  assert.equal(reviewerVersion("opencode v2.3.2"), "2.3.2");
  assert.equal(reviewerVersion("codex-cli 0.172.0"), "0.172.0");
  assert.equal(reviewerVersion("1.5.16"), "1.5.16");
  assert.equal(reviewerVersion("opencode v2.3.2-alpha.1"), null);
});

test("legacy Kimi state is reported before probing or creating a new run", async t => {
  const { plan, checkout, call, env } = fixture(t);
  const { previousArtifactPath } = await import("../plugins/plan-tango/core/scripts/runtime-paths.mjs");
  const saved = previousArtifactPath(plan, "state.json");
  const contents = '{"reviewer":"kimi","iter":2}\n';
  writeFileSync(saved, contents);
  const result = call("stages", "setup", "--host", "codex", "--repo-root", checkout, "--plan-arg", plan, "--resume");
  assert.equal(result.abort_reason, "removed_reviewer");
  assert.equal(result.lock_acquired, false);
  assert.equal(readFileSync(saved, "utf8"), contents);
  assert.throws(() => readdirSync(env.PLAN_TANGO_HOME), /ENOENT/);
});

test("stages finalize handles multi-section, singular, and unmatched location hints", t => {
  const { root, checkout, plan, call } = fixture(t);
  const fake = path.join(root, "codex");
  const block = [
    "BLOCK: Fix two issues.",
    "",
    "1. [SEVERITY: major] Update steps and acceptance",
    "   File/section: Steps 1-2 and Acceptance",
    "   Problem: Both sections need alignment.",
    "   Suggested fix: Align Steps and Acceptance.",
    "",
    "2. [SEVERITY: major] Fix step verification",
    "   File/section: Step 3",
    "   Problem: Step verification is missing.",
    "   Suggested fix: Add verification to Steps.",
  ].join("\n");
  const event = (answer) => JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } });
  writeFileSync(fake, [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then echo "codex-cli 0.172.0"; exit; fi',
    'body=$(cat)',
    'printf "%s\\n" \'{"type":"thread.started","thread_id":"thread-multi"}\'',
    'case "$body" in',
    "*'Aligned acceptance.'*) printf '%s\\n' '" + event("ALLOW: Ready.") + "';;",
    "*) printf '%s\\n' '" + event(block) + "';;",
    "esac",
  ].join("\n"));
  chmodSync(fake, 0o700);
  const setup = call("stages", "setup", "--host", "agy", "--reviewer", "codex", "--repo-root", checkout, "--plan-arg", plan);
  assert.equal(setup.ok, true, JSON.stringify(setup));
  const args = ["--plan", plan, "--session", setup.lock_session_id];
  const review = call("stages", "review", ...args);
  assert.equal(review.status, "edit_required", JSON.stringify(review));
  assert.ok(review.edits.every(edit => edit.before !== null));
  const ids = review.edits.map(edit => edit.hash).join(",");
  writeFileSync(plan, before.replace("Keep this section unchanged.", "Aligned acceptance."));
  const finalized = call("stages", "finalize", ...args, "--applied", ids);
  assert.equal(finalized.status, "continue", JSON.stringify(finalized));
  assert.equal(call("stages", "review", ...args).status, "converged");
});

const fakeOpenCode = path.join(repoRoot, "tests", "fixtures", "fake-opencode.mjs");
const { qualified } = await import("../plugins/plan-tango/core/reviewers/qualified.mjs");
const openCodeAccepted = qualified("opencode", "codex", "2.3.2");
const requireOpenCode = t => {
  if (!openCodeAccepted) t.skip("OpenCode 2.3.2 is not a qualified codex reviewer on " + process.platform);
  return openCodeAccepted;
};
function gone(pid) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      return error.code === "ESRCH";
    }
    spawnSync(process.execPath, ["-e", ""]);
  }
  return false;
}

// The fake CLI sits first on PATH. Its scenario and markers live beside the binary,
// so the review server's allowlisted environment cannot reach them.
function opencode(t, scenario, extra = {}) {
  const context = fixture(t);
  const bin = path.join(context.root, "bin");
  mkdirSync(bin);
  copyFileSync(fakeOpenCode, path.join(bin, "opencode"));
  chmodSync(path.join(bin, "opencode"), 0o700);
  writeFileSync(path.join(bin, "scenario"), scenario);
  const env = { ...context.env, SYNTHETIC_API_KEY: "synthetic-one", ...extra, PATH: bin + path.delimiter + context.env.PATH };
  for (const key of ["ANTHROPIC_API_KEY"]) if (!(key in extra)) delete env[key];
  const call = (name, ...args) => {
    const result = spawnSync(process.execPath, [path.join(scripts, name + ".mjs"), ...args], { env, encoding: "utf8" });
    assert.ok(result.stdout, result.stderr);
    return JSON.parse(result.stdout);
  };
  const marker = name => readFileSync(path.join(bin, name), "utf8");
  const params = model => {
    const prompt = path.join(context.root, "prompt.txt");
    writeFileSync(prompt, "Review this fixture plan.");
    const file = path.join(context.root, "params.json");
    writeFileSync(file, JSON.stringify({ reviewer: "opencode", host: "codex", repo_root: context.checkout, prompt_file: prompt,
      output_last_message_file: path.join(context.root, "output.txt"), thread_mode: "fresh", settings: { model } }));
    return file;
  };
  return { ...context, bin, env, call, marker, params };
}

test("OpenCode review refuses an unqualified binary before any server starts", async t => {
  const { bin, call, params } = opencode(t, "cli_version_mismatch");
  const result = call("run-review", "--reviewer", "opencode", params("synthetic/model"));
  assert.equal(result.reason, "reviewer_profile_unverified");
  assert.equal(result.checks.cli, "ok");
  assert.equal(result.checks.qualified, "fail");
  assert.equal(result.checks.bind, "not_checked");
  assert.match(result.message, /2\.4\.1/);
  assert.equal(existsSync(path.join(bin, "serve.args")), false);
});

test("OpenCode review stops before any server when the selected provider has no credentials", async t => {
  requireOpenCode(t);
  const { bin, call, params } = opencode(t, "ok");
  const result = call("run-review", "--reviewer", "opencode", params("anthropic/claude-x"));
  assert.equal(result.verdict, "ERROR");
  assert.equal(result.reason, "opencode_auth_unavailable");
  assert.equal(result.checks.auth, "fail");
  assert.equal(result.checks.bind, "not_checked");
  assert.match(result.message, /ANTHROPIC_API_KEY/);
  assert.equal(existsSync(path.join(bin, "serve.args")), false);
  assert.equal(existsSync(path.join(bin, "run.txt")), false);
});

test("OpenCode review stops before the plan when loopback bind is denied", async t => {
  requireOpenCode(t);
  const { checkout, plan, bin, env, call, params } = opencode(t, "bind_denied");
  const result = call("run-review", "--reviewer", "opencode", params("synthetic/model"));
  assert.equal(result.verdict, "ERROR");
  assert.equal(result.reason, "opencode_loopback_bind_denied");
  for (const stage of ["cli", "qualified", "auth"]) assert.equal(result.checks[stage], "ok", stage);
  assert.ok(["bind", "server"].some(stage => result.checks[stage] === "fail"), JSON.stringify(result.checks));
  assert.equal(result.checks.provider_request, "not_checked");
  assert.match(result.message, /bind|listen/);
  assert.equal(existsSync(path.join(bin, "run.txt")), false);

  // init refuses for the same reason before it takes a lock or writes a run.
  const setup = call("stages", "setup", "--host", "codex", "--reviewer", "opencode", "--repo-root", checkout, "--plan-arg", plan,
    "--cli", JSON.stringify({ model: "synthetic/model" }));
  assert.equal(setup.abort_reason, "opencode_loopback_bind_denied", JSON.stringify(setup));
  assert.equal(setup.lock_acquired, false);
  assert.equal(readFileSync(plan, "utf8"), before);
  assert.throws(() => readdirSync(env.PLAN_TANGO_HOME), /ENOENT/);
});

for (const [scenario, model, reason, stage] of [
  ["server_exit", "synthetic/model", "opencode_server_failed", "server"],
  ["server_version_mismatch", "synthetic/model", "unsupported_version", "server_version"],
  ["wrong_location", "synthetic/model", "opencode_location_mismatch", "catalog"],
  ["missing_model", "synthetic/model", "model_unavailable", "model"],
  ["no_variant", "synthetic/model#high", "variant_unavailable", "model"],
  ["bad_permissions", "synthetic/model", "reviewer_profile_unverified", "profile"],
  ["missing_agent", "synthetic/model", "reviewer_profile_unverified", "profile"],
  ["client_connect_denied", "synthetic/model", "opencode_loopback_connect_denied", "provider_request"],
]) {
  test(`OpenCode review reports ${reason} from the ${stage} check`, async t => {
    requireOpenCode(t);
    const sent = scenario === "client_connect_denied";
    const { bin, call, params } = opencode(t, scenario);
    const result = call("run-review", "--reviewer", "opencode", params(model));
    assert.equal(result.verdict, "ERROR", JSON.stringify(result));
    assert.equal(result.reason, reason, JSON.stringify(result));
    assert.equal(result.checks[stage], "fail", JSON.stringify(result.checks));
    assert.equal(result.checks.server_stop, "ok", JSON.stringify(result.checks));
    assert.equal(result.checks.provider_request, sent ? "fail" : "not_checked");
    assert.ok(result.message.trim(), "the refusal names its cause");
    assert.equal(existsSync(path.join(bin, "run.txt")), sent, "the plan leaves only after every check passed");
  });
}

test("OpenCode review passes only the selected provider's credentials to its private server", async t => {
  requireOpenCode(t);
  const { root, checkout, call, params, marker } = opencode(t, "ok",
    { SYNTHETIC_API_KEY: "synthetic-one", ANTHROPIC_API_KEY: "synthetic-two", PLAN_TANGO_REVIEW_TIMEOUT_MS: "60000" });
  const file = params("synthetic/model");
  const result = call("run-review", "--reviewer", "opencode", file);
  assert.equal(result.verdict, "BLOCK", JSON.stringify(result));
  assert.equal(result.reviewer, "opencode");
  assert.equal(result.checks.provider_request, "ok");
  assert.equal(result.checks.server_stop, "ok");

  const server = marker("serve.env").split("\n");
  assert.ok(server.includes("SYNTHETIC_API_KEY") && server.includes("OPENCODE_PASSWORD"));
  for (const key of ["ANTHROPIC_API_KEY", "PLAN_TANGO_HOME", "PLAN_TANGO_REVIEW_TIMEOUT_MS"]) {
    assert.equal(server.includes(key), false, key + " reached the review server");
  }
  const run = JSON.parse(marker("run.txt"));
  assert.equal(run.pwd, checkout);
  assert.ok(run.keys.includes("OPENCODE_PASSWORD"));
  assert.equal(run.keys.some(key => /API_KEY/.test(key)), false, "the client carries no provider key");
  assert.deepEqual(run.args.slice(0, 2), ["run", "--server"]);
  assert.ok(run.args.includes("--archived") && run.args.includes("plan-tango-reviewer"));

  const [home, data, pwd] = marker("serve.home").split("\n");
  assert.notEqual(home, process.env.HOME);
  assert.ok(data.startsWith(home) && pwd === checkout);
  assert.equal(existsSync(home), false, "the private database, log and cache directory is removed");
  assert.match(marker("serve.args"), /^serve --stdio --hostname 127\.0\.0\.1 --port 0\n$/);
  // Three readiness calls from the runner, then the client's own health check.
  assert.match(marker("api.txt"), /^\/api\/info ok\n\/api\/model ok\n\/api\/agent ok\n\/api\/info ok\n$/);
  assert.equal(marker("prompt.txt"), readFileSync(path.join(root, "prompt.txt"), "utf8"));
});

test("Codex host completes a BLOCK and ALLOW cycle through the OpenCode reviewer and stops every server", async t => {
  requireOpenCode(t);
  const { checkout, plan, call, marker } = opencode(t, "ok", { SYNTHETIC_API_KEY: "synthetic-one" });
  const setup = call("stages", "setup", "--host", "codex", "--reviewer", "opencode", "--repo-root", checkout, "--plan-arg", plan,
    "--cli", JSON.stringify({ model: "synthetic/model" }));
  assert.equal(setup.ok, true, JSON.stringify(setup));
  const args = ["--plan", plan, "--session", setup.lock_session_id];
  const review = call("stages", "review", ...args);
  assert.equal(review.status, "edit_required", JSON.stringify(review));
  // The verdict waits in pending.json until the host applies the edit.
  assert.equal(JSON.parse(readFileSync(path.join(path.dirname(setup.state_path), "pending.json"), "utf8")).response.reviewer, "opencode");
  writeFileSync(plan, before.replace("## Acceptance", "Added verification.\n\n## Acceptance"));
  assert.equal(call("stages", "finalize", ...args, "--applied", review.edits[0].hash).status, "continue");
  assert.equal(call("stages", "review", ...args).status, "converged");
  const state = JSON.parse(readFileSync(setup.state_path, "utf8"));
  assert.equal(state.iter, 2);
  assert.equal(state.last_verdict, "ALLOW");
  assert.equal(call("lock", "inspect", "--plan", plan).present, false);
  assert.equal(existsSync(setup.workspace_path), false);
  const servers = marker("serve.pids").trim().split("\n").map(Number);
  assert.equal(servers.length, 3, "one private server for the init probe and one per iteration");
  for (const pid of servers) assert.ok(gone(pid), "private server " + pid + " is still running");
});

test("OpenCode review timeout stops the private server, records the attempt and releases the lock", async t => {
  requireOpenCode(t);
  const { checkout, plan, call, marker } = opencode(t, "hang_run",
    { SYNTHETIC_API_KEY: "synthetic-one", PLAN_TANGO_REVIEW_TIMEOUT_MS: "1000" });
  const setup = call("stages", "setup", "--host", "codex", "--reviewer", "opencode", "--repo-root", checkout, "--plan-arg", plan,
    "--cli", JSON.stringify({ model: "synthetic/model" }));
  assert.equal(setup.ok, true, JSON.stringify(setup));
  const review = call("stages", "review", "--plan", plan, "--session", setup.lock_session_id);
  assert.equal(review.status, "reviewer_timeout", JSON.stringify(review));
  assert.equal(review.response.checks.provider_request, "fail");
  assert.equal(review.response.checks.server_stop, "ok");
  const ledger = JSON.parse(readFileSync(path.join(path.dirname(setup.state_path), "ledger.json"), "utf8"));
  assert.equal(ledger.final_status, "reviewer_timeout");
  assert.equal(call("lock", "inspect", "--plan", plan).present, false);
  for (const pid of marker("serve.pids").trim().split("\n").map(Number)) assert.ok(gone(pid), "private server " + pid + " is still running");
});

test("OpenCode probe reports the binary, the server and the profile separately", async t => {
  requireOpenCode(t);
  const { checkout, call } = opencode(t, "ok");
  const full = call("run-review", "--probe", "--host", "codex", "--reviewer", "opencode", "--directory", checkout);
  assert.equal(full.ready, true, JSON.stringify(full));
  assert.deepEqual(full.checks, { cli: "ok", qualified: "not_checked", auth: "not_checked", bind: "ok", server: "ok", connect: "ok",
    server_version: "ok", catalog: "ok", model: "not_checked", profile: "ok", provider_request: "not_checked", server_stop: "ok" });
  const binary = call("run-review", "--probe", "--host", "codex", "--reviewer", "opencode");
  assert.equal(binary.ready, true);
  assert.equal(binary.checks.server, "not_checked");
  assert.equal(binary.checks.profile, "not_checked");
  const denied = opencode(t, "bind_denied");
  const refused = denied.call("run-review", "--probe", "--host", "codex", "--reviewer", "opencode", "--directory", denied.checkout);
  assert.equal(refused.ready, false, JSON.stringify(refused));
  assert.equal(refused.reason, "opencode_loopback_bind_denied");
});

test("OpenCode model catalog comes from the same private server and names the blocked stage", async t => {
  const ok = opencode(t, "ok");
  assert.deepEqual(ok.call("opencode-models", "--repo-root", ok.checkout),
    { ok: true, models: [{ id: "synthetic/model", variants: ["low", "high"] }] });
  const denied = opencode(t, "bind_denied");
  const result = denied.call("opencode-models", "--repo-root", denied.checkout);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "opencode_loopback_bind_denied");
  assert.ok(result.message.trim());
});

test("OpenCode diagnostics redact credentials and classify an unreachable server", async () => {
  const { diagnostic, opencodeFailure } = await import("../plugins/plan-tango/core/reviewers/opencode.mjs");
  assert.equal(diagnostic("\u001b[31mError\u001b[0m:  open failed\n  at serve\n"), "Error: open failed at serve");
  assert.equal(diagnostic("Authorization: Bearer abc.def-123"), "Authorization: [redacted]");
  assert.equal(diagnostic('OPENCODE_API_KEY="two words" x=1'), "OPENCODE_API_KEY=[redacted] x=1");
  assert.equal(diagnostic("Failed to start server. Is port 0 in use?"), "Failed to start server. Is port 0 in use?");
  assert.equal(diagnostic("x".repeat(500)).length, 240);
  assert.equal(opencodeFailure({ stdout: '{"type":"error","error":{"message":"Could not reach server at http://127.0.0.1:1: EPERM: Was there a typo in the url or port?"}}', stderr: "" }),
    "opencode_loopback_connect_denied");
  assert.equal(opencodeFailure({ stdout: '{"type":"error","error":{"message":"Server at http://127.0.0.1:1 rejected the password"}}', stderr: "" }),
    "opencode_server_auth_failed");
  assert.equal(opencodeFailure({ stdout: "", stderr: "PlatformError: PermissionDenied: FileSystem.open (/x/opencode.log)" }),
    "opencode_permission_denied");
});
