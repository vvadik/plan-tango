#!/usr/bin/env node
import { run } from "../../../core/reviewers/codex.mjs";
import { emit, readParams } from "../../../core/reviewers/common.mjs";

const paramsPath = process.argv.slice(2).find((arg) => arg !== "--verbose-output");
try {
  emit(await run(readParams(paramsPath), { verbose: process.argv.includes("--verbose-output") }));
} catch (error) {
  emit({ verdict: "ERROR", reviewer: "codex", reason: error.reason || "wrapper_exception", message: String(error.message || error) });
}
