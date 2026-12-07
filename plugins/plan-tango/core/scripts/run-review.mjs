#!/usr/bin/env node
import { getReviewer, probeReviewers, probeReviewer } from "../reviewers/index.mjs";
import { isCli, validateReviewerSettings } from "../registry.mjs";
import { emit, readParams } from "../reviewers/common.mjs";

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value.startsWith("--")) {
      const key = value.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        args[key] = next;
        i++;
      } else args[key] = true;
    } else args._.push(value);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args["probe-all"]) {
    emit({ ok: true, reviewers: await probeReviewers(args.host, args.directory) });
    return;
  }
  const reviewerId = args.reviewer;
  if (!reviewerId) {
    emit({ verdict: "ERROR", reason: "reviewer_missing", message: "--reviewer is required" });
    return;
  }
  try {
    const reviewer = await getReviewer(reviewerId);
    if (args.probe) {
      emit(await probeReviewer(reviewerId, args.host, args.directory));
      return;
    }
    const params = readParams(args._[0]);
    if (params.reviewer && params.reviewer !== reviewerId) {
      emit({ verdict: "ERROR", reason: "reviewer_mismatch", expected: params.reviewer, actual: reviewerId });
      return;
    }
    const host = params.host || args.host;
    if (!isCli(host)) throw Object.assign(new Error("Host is required"), { reason: "host_missing" });
    if (host === reviewerId) throw Object.assign(new Error("Choose a different reviewer"), { reason: "same_host_reviewer" });
    const settingsError = validateReviewerSettings(reviewerId, { ...params.settings, thread_mode: params.thread_mode });
    if (settingsError) throw Object.assign(new Error(settingsError.detail), { reason: settingsError.error });
    if (args["fresh-retry"]) throw Object.assign(new Error("Start an explicit fresh run"), { reason: "automatic_retry_removed" });
    const result = await reviewer.run({ ...params, host }, { verbose: args["verbose-output"] === true });
    emit(result);
  } catch (error) {
    emit({
      verdict: "ERROR",
      reviewer: reviewerId,
      reason: error.reason || "wrapper_exception",
      message: String(error.message || error),
      ...(error.field ? { missing_field: error.field } : {}),
    });
  }
}

main();
