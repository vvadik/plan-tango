#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

function silent() {
  process.exit(0);
}

try {
  const pluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  if (!pluginRoot) silent();
  const coreScripts = path.join(pluginRoot, "core", "scripts");
  const loader = path.join(coreScripts, "load-config.mjs");
  const updateCheck = path.join(coreScripts, "update-check.mjs");
  const pluginJson = path.join(pluginRoot, ".claude-plugin", "plugin.json");
  if (!existsSync(loader) || !existsSync(updateCheck) || !existsSync(pluginJson)) silent();

  const config = spawnSync(process.execPath, [loader, "--merge", "--host", "claude", "--cli", "{}"], {
    encoding: "utf8",
    timeout: 1500,
    windowsHide: true,
  });
  if (config.status !== 0) silent();
  let effective;
  try {
    effective = JSON.parse(config.stdout);
  } catch {
    silent();
  }
  if (effective.merged?.update_check === false) silent();

  let current;
  try {
    current = JSON.parse(readFileSync(pluginJson, "utf8")).version;
  } catch {
    silent();
  }
  if (typeof current !== "string") silent();

  const result = spawnSync(process.execPath, [updateCheck, "--current-version", current], {
    encoding: "utf8",
    timeout: 4500,
    windowsHide: true,
  });
  if (!result || result.status !== 0 || !result.stdout) silent();
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    silent();
  }
  if (parsed?.status === "newer-available" && typeof parsed.message === "string") {
    process.stdout.write(`${JSON.stringify({
      systemMessage: parsed.message,
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: `[plan-tango update notice — surface to user] ${parsed.message} If you respond to the user, briefly acknowledge this update is available.`,
      },
    })}\n`);
  }
} catch {
  silent();
}
process.exit(0);
