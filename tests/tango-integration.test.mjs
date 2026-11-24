import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
  assert.throws(() => parseResponse(render(events.slice(0, -1))));
  assert.throws(() => parseResponse(render([...events, event("error")])));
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
