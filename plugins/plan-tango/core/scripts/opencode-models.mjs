#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { catalog } from "../reviewers/opencode.mjs";

try {
  const options = new Map();
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) {
    if (!["--repo-root", "--filter"].includes(argv[i]) || argv[i + 1] === undefined) throw new Error("Invalid arguments");
    options.set(argv[i], argv[i + 1]);
  }
  const root = realpathSync(options.get("--repo-root") ?? process.cwd());
  const models = await catalog(root, options.get("--filter"));
  process.stdout.write(JSON.stringify({ ok: true, models }) + "\n");
} catch {
  process.stdout.write(JSON.stringify({ ok: false, reason: "model_catalog_unavailable" }) + "\n");
  process.exitCode = 1;
}
