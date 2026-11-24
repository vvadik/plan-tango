#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { profileEnv, profileHome, verifyProfile } from "../reviewers/agy.mjs";

try {
  if (!process.stdin.isTTY) throw new Error("Interactive terminal required");
  if (!verifyProfile()) throw new Error("Install the agy reviewer profile first");
  const result = spawnSync("agy", [], { cwd: profileHome(), env: profileEnv(), stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} catch (error) {
  process.stderr.write(error.message + "\n");
  process.exitCode = 1;
}
