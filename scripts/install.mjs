#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const args = { force: false, check: false };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value === "--force") args.force = true;
    else if (value === "--check") args.check = true;
    else if (value === "--target") args.target = path.resolve(argv[++i]);
    else if (value === "--help" || value === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${value}`);
  }
  return args;
}

function installSkill(name, source, skillsRoot, force, check) {
  const target = path.join(skillsRoot, name);
  const required = name === "plan-tango" ? ["SKILL.md", "core/scripts/run-review.mjs", "core/agents/kimi-reviewer.md"] : ["SKILL.md"];
  const missing = required.filter((relative) => !existsSync(path.join(target, relative)));
  if (check) return { name, target, installed: missing.length === 0, missing };
  if (existsSync(target) && !force) throw new Error(`${target} already exists. Re-run with --force to replace it.`);
  const temp = path.join(skillsRoot, `.${name}.tmp-${process.pid}`);
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { recursive: true });
  try {
    cpSync(source, path.join(temp, "SKILL.md"));
    if (name === "plan-tango") cpSync(path.join(ROOT, "plugins", "plan-tango", "core"), path.join(temp, "core"), { recursive: true });
    if (existsSync(target)) rmSync(target, { recursive: true });
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
  return { name, target, installed: true };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write("Usage: node scripts/install.mjs [--target <skills-dir>] [--force] [--check]\n");
    return;
  }
  const skillsRoot = args.target || path.join(homedir(), ".agents", "skills");
  if (!args.check) mkdirSync(skillsRoot, { recursive: true });
  const results = [
    installSkill("plan-tango", path.join(ROOT, "skills", "plan-tango", "SKILL.md"), skillsRoot, args.force, args.check),
    installSkill("plan-tango-settings", path.join(ROOT, "skills", "plan-tango-settings", "SKILL.md"), skillsRoot, args.force, args.check),
  ];
  process.stdout.write(`${JSON.stringify({ ok: results.every((item) => item.installed), skills_root: skillsRoot, skills: results }, null, 2)}\n`);
  if (!args.check && results.every((item) => item.installed)) {
    process.stdout.write("Kimi: /skill:plan-tango\nCodex: $plan-tango\nSettings: /skill:plan-tango-settings or $plan-tango-settings\n");
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error.message || error}\n`);
  process.exit(1);
}
