#!/usr/bin/env node
import { getReviewer, probeReviewers } from "../reviewers/index.mjs";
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
    emit({ ok: true, reviewers: await probeReviewers() });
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
      emit(await reviewer.probe());
      return;
    }
    const params = readParams(args._[0]);
    if (params.reviewer && params.reviewer !== reviewerId) {
      emit({ verdict: "ERROR", reason: "reviewer_mismatch", expected: params.reviewer, actual: reviewerId });
      return;
    }
    const forcedFresh = args["fresh-retry"] === true && Boolean(params.resume_thread_id);
    if (args["fresh-retry"]) params.resume_thread_id = null;
    const result = await reviewer.run(params, { verbose: args["verbose-output"] === true });
    if (forcedFresh && result.session_id) {
      result.fallback_to_fresh = true;
      result.forced_fresh_retry = true;
    }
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
