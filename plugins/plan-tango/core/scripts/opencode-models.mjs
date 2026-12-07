#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { reviewerErrorMessage } from "../reviewers/common.mjs";
import { catalog } from "../reviewers/opencode.mjs";

try {
  const options = new Map();
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) {
    if (!["--repo-root", "--filter"].includes(argv[i]) || argv[i + 1] === undefined) throw Object.assign(new Error("Invalid arguments"), { reason: "invalid_arguments" });
    options.set(argv[i], argv[i + 1]);
  }
  const root = realpathSync(options.get("--repo-root") ?? process.cwd());
  const models = await catalog(root, options.get("--filter"));
  process.stdout.write(JSON.stringify({ ok: true, models }) + "\n");
} catch (error) {
  // The catalog comes from the same private server as the review, so its refusal
  // names the blocked stage instead of a generic "unavailable".
  const reason = error.reason || "model_catalog_unavailable";
  process.stdout.write(JSON.stringify({ ok: false, reason, message: reviewerErrorMessage(error) }) + "\n");
  process.exitCode = 1;
}
