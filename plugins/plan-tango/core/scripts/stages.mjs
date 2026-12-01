#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { artifactPath, slugForPlan } from "./runtime-paths.mjs";
import { reviewerDefaults } from "../registry.mjs";

const scripts = path.dirname(fileURLToPath(import.meta.url));
const values = new Map();
const [stage, ...argv] = process.argv.slice(2);

function json(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function store(file, value) {
  const temp = file + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}

function call(script, args = [], input) {
  const result = spawnSync(process.execPath, [path.join(scripts, script + ".mjs"), ...args], {
    input: input === undefined ? undefined : JSON.stringify(input), encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  });
  if (!result.stdout) throw new Error(result.error?.message || script + " returned no result");
  return JSON.parse(result.stdout);
}

function requireOk(result) {
  if (!result.ok) throw new Error(result.abort_reason || result.reason || result.error || "stage_failed");
  return result;
}

function hash(text) {
  return createHash("sha256").update(text).digest("hex");
}

function sectionBounds(headings, heading, textLength) {
  const next = headings.find(item => item.index > heading.index && item[1].length <= heading[1].length);
  return { start: heading.index, end: next?.index ?? textLength };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function candidateRange(text, hint) {
  const name = String(hint || "").trim().replace(/^`+|`+$/g, "").replace(/^#+\s*/, "").toLowerCase();
  if (!name) return null;
  const headings = [...text.matchAll(/^([#]{1,6})\s+(.*?)\s*$/gm)];
  const exact = headings.filter(heading => heading[2].trim().toLowerCase() === name);
  if (exact.length === 1) return sectionBounds(headings, exact[0], text.length);
  const matched = headings.filter(heading => {
    const title = heading[2].trim().toLowerCase();
    if (!title) return false;
    const candidates = [title];
    if (title.length > 3 && title.endsWith("s")) candidates.push(title.slice(0, -1));
    return candidates.some(candidate => new RegExp(`(?:^|[^\\p{L}\\p{N}_])${escapeRegExp(candidate)}(?:$|[^\\p{L}\\p{N}_])`, "iu").test(name));
  });
  if (!matched.length) return null;
  const bounds = matched.map(heading => sectionBounds(headings, heading, text.length));
  return {
    start: Math.min(...bounds.map(item => item.start)),
    end: Math.max(...bounds.map(item => item.end)),
  };
}

function mergeRanges(ranges) {
  const sorted = ranges.slice().sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (!last || range.start > last.end) merged.push({ ...range });
    else if (range.end > last.end) last.end = range.end;
  }
  return merged;
}

function validateEdits(before, after, edits) {
  if ((!edits.length && before !== after) || (edits.length && before === after)) throw new Error("unexpected_plan_diff");
  if (!edits.length) return;
  if (edits.some(edit => !edit.range)) return;
  const merged = mergeRanges(edits.map(edit => edit.range));
  let beforeOffset = 0;
  let afterOffset = 0;
  const originalRanges = [];
  const segments = [];
  for (const range of merged) {
    if (range.start < beforeOffset) throw new Error("invalid_edit_scope");
    segments.push(before.slice(beforeOffset, range.start));
    originalRanges.push(before.slice(range.start, range.end));
    beforeOffset = range.end;
  }
  segments.push(before.slice(beforeOffset));
  for (const [index, segment] of segments.entries()) {
    if (index === 0) {
      if (!after.startsWith(segment)) throw new Error("unexpected_plan_diff");
      afterOffset = segment.length;
    } else if (index === segments.length - 1) {
      const boundary = after.length - segment.length;
      if (!after.endsWith(segment) || boundary < afterOffset) throw new Error("unexpected_plan_diff");
      if (after.slice(afterOffset, boundary) === originalRanges[index - 1]) throw new Error("applied_finding_unchanged");
    } else {
      const boundary = after.indexOf(segment, afterOffset);
      if (boundary < 0 || !segment || after.indexOf(segment, boundary + 1) !== -1) throw new Error("ambiguous_edit_scope");
      if (after.slice(afterOffset, boundary) === originalRanges[index - 1]) throw new Error("applied_finding_unchanged");
      afterOffset = boundary + segment.length;
    }
  }
}

function parseOutcomes(items) {
  const applied = (values.get("applied") || "").split(",").filter(Boolean);
  const deferred = (values.get("deferred") || "").split(",").filter(Boolean);
  const outcomes = new Map();
  const reasons = new Set(["anchor_missing", "ambiguous_anchor", "overlapping_edit", "permission_denied", "user_skipped"]);
  for (const id of applied) {
    if (outcomes.has(id)) throw new Error("duplicate_finding_status");
    outcomes.set(id, { action: "applied" });
  }
  for (const entry of deferred) {
    const [id, note, extra] = entry.split(":");
    if (outcomes.has(id) || !reasons.has(note) || extra !== undefined) throw new Error("invalid_deferred_status");
    outcomes.set(id, { action: "deferred", note });
  }
  if (outcomes.size !== items.length || items.some(item => !outcomes.has(item.hash))) throw new Error("incomplete_finding_status");
  return outcomes;
}

function setup() {
  const index = argv.indexOf("--input-file");
  if (index !== -1) {
    const file = argv[index + 1];
    const rootIndex = argv.indexOf("--staging-root");
    const root = argv[rootIndex + 1];
    if (!file || rootIndex === -1 || !root || !path.isAbsolute(root) || !path.isAbsolute(file)) throw new Error("invalid_staging_path");
    const stagingRoot = realpathSync(root);
    if (stagingRoot !== realpathSync(path.dirname(file))) throw new Error("invalid_staging_path");
    const stagingFile = path.join(stagingRoot, path.basename(file));
    const fd = openSync(stagingFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let input;
    let verified;
    try {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o077n) || stat.size > 65536n) {
        throw new Error("unsafe_staging_file");
      }
      verified = stat;
      const contents = readFileSync(fd, "utf8");
      try {
        input = JSON.parse(contents);
      } catch {
        throw new Error("invalid_staging_json");
      }
    } finally {
      try {
        if (verified) {
          const current = lstatSync(stagingFile, { bigint: true, throwIfNoEntry: false });
          if (current?.dev === verified.dev && current.ino === verified.ino) unlinkSync(stagingFile);
        }
      } finally {
        closeSync(fd);
      }
    }
    for (const key of ["--input-file", "--staging-root"]) argv.splice(argv.indexOf(key), 2);
    if (argv.includes("--cli")) throw new Error("duplicate_cli_input");
    argv.push("--cli", JSON.stringify(input));
  }
  if (!argv.includes("--cli")) argv.push("--cli", "{}");
  return call("init", argv);
}

function runStage() {
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith("--") || argv[i + 1] === undefined) throw new Error("invalid_arguments");
    values.set(argv[i].slice(2), argv[i + 1]);
  }
  const plan = values.get("plan");
  const token = values.get("session");
  if (!plan || !token) throw new Error("plan_and_session_required");
  const slug = slugForPlan(plan);
  const statePath = artifactPath(plan, "state.json");
  const pendingPath = artifactPath(plan, "pending.json");
  const lockArgs = ["--plan", plan, "--session", token];
  const refresh = () => requireOk(call("lock", ["refresh", ...lockArgs]));
  const release = () => requireOk(call("lock", ["release", ...lockArgs, "--pid", String(process.pid)]));
  requireOk(call("lock", ["stage-start", ...lockArgs, "--pid", String(process.pid)]));
  try {
    const state = json(statePath);
    const iter = state.iter + 1;
    const current = readFileSync(plan, "utf8");
    function ledger(response, entries, finalStatus, iteration = iter) {
      return requireOk(call("ledger", [], { plan_path: plan, run_id: state.run_id, iter: iteration, attempt: 1,
        response, entries, ...(finalStatus ? { final_status: finalStatus } : {}) }));
    }
    function commit(iteration, response, findingHashes, extra = {}) {
      const result = call("commit-iter", [], {
        state_path: statePath, iter: iteration, plan_path: plan, finding_hashes: findingHashes,
        verdict: response.verdict, reviewer_session_id: response.session_id, lock: { slug, session_id: token }, ...extra,
      });
      if (result.reason !== "iter_already_committed") requireOk(result);
    }

    if (stage === "review") {
      if (existsSync(pendingPath)) throw new Error("pending_edit_requires_finalize");
      if (hash(current) !== state.last_known_plan_hash) throw new Error("external_modification");
      const snapshot = requireOk(call("snapshot", ["--plan", plan, "--iter", String(iter)]));
      const settings = Object.fromEntries(Object.entries(state.settings).filter(([key]) =>
        Object.hasOwn(reviewerDefaults[state.reviewer], key)));
      const params = requireOk(call("prepare-iter", [
        "--host", state.host, "--reviewer", state.reviewer, "--plan", plan, "--slug", slug,
        "--iter", String(iter), "--repo-root", state.repo_root, "--thread-mode", settings.thread_mode,
        "--state-settings", JSON.stringify(settings), "--workspace", artifactPath(plan, "workspace"),
        "--template", path.resolve(scripts, "../references/review-prompt-template.md"),
        "--resume-thread-id", state.reviewer_session_id || "null",
        ...(state.evidence || []).flatMap(file => ["--evidence", file]),
      ]));
      const response = call("run-review", ["--reviewer", state.reviewer, params.params_file]);
      refresh();
      if (hash(readFileSync(plan, "utf8")) !== hash(current)) throw new Error("external_modification");
      const classified = ["ALLOW", "BLOCK"].includes(response.verdict)
        ? call("apply-fixes", [], { plan_path: plan, findings: response.findings || [] }) : null;
      const stop = classified ? call("evaluate-stop", [], { ...response, classified: classified.classified,
        settings: state.settings, current_iter: iter, history: state.findings_history }) : { status: response.reason || response.verdict };
      if (stop.action !== "continue") {
        const polish = ["converged-with-polish", "converged-lenient"].includes(stop.status);
        const converged = classified && (stop.status === "converged" || polish);
        ledger(response, classified?.ledger_template.map(item => ({
          ...item, ...(polish ? { action: "advisory", note: stop.status } :
            item.action === "applied" ? { action: "deferred", note: stop.status } : {}),
        })) || [], stop.status);
        try {
          if (converged) {
            commit(iter, response, classified.classified.map(item => item.hash),
              { polish_advisory: polish ? classified.advisory_plan : [] });
            requireOk(call("workspace", ["cleanup", "--slug", slug, "--plan", plan]));
          }
        } finally {
          release();
        }
        return { ok: true, status: stop.status, response, snapshot: snapshot.snapshot };
      }
      const edits = classified.edit_plan.map(item => ({ ...item, range: candidateRange(current, item.location_hint) }));
      store(pendingPath, { iter, run_id: state.run_id, hash: hash(current), snapshot: snapshot.snapshot,
        response, edits, ledger: classified.ledger_template });
      return { ok: true, status: "edit_required", iter, edits: edits.map(item => ({ ...item,
        before: item.range ? current.slice(item.range.start, item.range.end) : null })) };
    }

    if (stage !== "finalize") throw new Error("invalid_stage");
    const pending = json(pendingPath);
    if (pending.run_id !== state.run_id || ![state.iter, iter].includes(pending.iter)) throw new Error("pending_iteration_mismatch");
    const outcomes = parseOutcomes(pending.edits);
    const before = readFileSync(pending.snapshot, "utf8");
    if (hash(before) !== pending.hash) throw new Error("snapshot_hash_mismatch");
    validateEdits(before, current, pending.edits.filter(item => outcomes.get(item.hash).action === "applied"));
    ledger(pending.response, pending.ledger.map(item => ({ ...item, ...outcomes.get(item.hash) })), undefined, pending.iter);
    commit(pending.iter, pending.response, pending.edits.map(item => item.hash));
    unlinkSync(pendingPath);
    return { ok: true, status: "continue", iter: pending.iter };
  } finally {
    call("lock", ["stage-end", ...lockArgs, "--pid", String(process.pid)]);
  }
}

try {
  process.stdout.write(JSON.stringify(stage === "setup" ? setup() : runStage()) + "\n");
} catch (error) {
  process.stdout.write(JSON.stringify({ ok: false, reason: error.message }) + "\n");
  process.exitCode = 1;
}
