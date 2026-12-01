import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
