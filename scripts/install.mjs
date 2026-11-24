#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cliIds, isCli } from "../plugins/plan-tango/core/registry.mjs";
import { agent, agentSource, profileHome } from "../plugins/plan-tango/core/reviewers/agy.mjs";

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const names = ["plan-tango", "plan-tango-settings"];

function args(argv) {
  const options = { hosts: cliIds, reviewers: cliIds, target: path.join(homedir(), ".agents", "skills") };
  while (argv.length) {
    const flag = argv.shift();
    if (["--check", "--force", "--help"].includes(flag)) options[flag.slice(2)] = true;
    else if (flag === "--target" && argv.length) options.target = path.resolve(argv.shift());
    else if (["--hosts", "--reviewers"].includes(flag)) {
      const value = argv.shift();
      if (!value) throw new Error("Missing value for " + flag);
      const ids = value === "none" ? [] : value.split(",");
      if (!ids.every(isCli)) throw new Error("Unknown CLI in " + flag);
      options[flag.slice(2)] = [...new Set(ids)];
    } else throw new Error("Unknown option " + flag);
  }
  return options;
}

function listTree(from, to, add) {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) listTree(src, dest, add);
    else if (entry.isFile()) add(dest, readFileSync(src));
  }
}

function writeAtomic(target, bytes) {
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temp = target + "." + randomUUID();
  writeFileSync(temp, bytes, { mode: 0o600, flag: "wx" });
  renameSync(temp, target);
}

function main() {
  const options = args(process.argv.slice(2));
  if (options.help) {
    process.stdout.write("Usage: plan-tango [--target <dir>] [--hosts codex,opencode,agy|none] [--reviewers codex,opencode,agy|none] [--check] [--force]\n");
    return;
  }
  const files = new Map();
  const core = path.join(options.target, "plan-tango", "core");
  const incoming = path.join(source, "plugins", "plan-tango", "core");
  if (options.hosts.length || options.reviewers.length) {
    listTree(incoming, core, (target, bytes) => files.set(target, bytes));
  }
  for (const name of names) {
    if (options.hosts.length) files.set(path.join(options.target, name, "SKILL.md"), readFileSync(path.join(source, "skills", name, "SKILL.md")));
  }
  const generated = new Set();
  if (options.hosts.includes("opencode")) {
    const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "opencode", "commands");
    for (const name of names) {
      const target = path.join(dir, name + ".md");
      files.set(target, Buffer.from("<!-- Managed by Plan Tango -->\nRun the " + name +
        " skill using HOST=opencode and CORE=" + JSON.stringify(core) + ".\nArguments: $ARGUMENTS\n"));
      generated.add(target);
    }
  }
  if (options.reviewers.includes("agy")) {
    const target = path.join(profileHome(), ".gemini", "config", "agents", agent + ".md");
    files.set(target, readFileSync(agentSource));
    generated.add(target);
  }

  const nativeSkills = path.join(homedir(), ".agents", "skills");
  const canonical = (file) => existsSync(file) ? realpathSync(file) : path.resolve(file);
  let agyManifest;
  if (options.hosts.includes("agy") && canonical(options.target) !== canonical(nativeSkills)) {
    const manifest = path.join(homedir(), ".gemini", "config", "skills.json");
    const config = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) : {};
    if (!config || typeof config !== "object" || Array.isArray(config) ||
        (config.entries !== undefined && !Array.isArray(config.entries))) {
      throw new Error("Invalid Antigravity skill manifest: " + manifest);
    }
    const entries = config.entries || [];
    const sameDirectory = entries.some(entry => typeof entry?.path === "string" &&
      canonical(path.resolve(path.dirname(manifest), entry.path)) === canonical(options.target) &&
      !entry.exclude?.some(name => names.includes(name)) &&
      (!entry.include_only || names.every(name => entry.include_only.includes(name))));
    if (!sameDirectory) {
      const entry = { path: options.target, include_only: names };
      agyManifest = [manifest, JSON.stringify({ ...config, entries: [...entries, entry] }, null, 2) + "\n"];
    }
  }

  const manifestPath = path.join(options.target, "plan-tango", ".managed-files.json");
  const managed = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : [];
  const changed = [];
  for (const [target, bytes] of files) {
    if (!existsSync(target) || !readFileSync(target).equals(bytes)) changed.push(target);
  }
  if (options.check) {
    if (agyManifest) changed.push(agyManifest[0]);
    process.stdout.write(JSON.stringify({ ok: changed.length === 0, core, missing_or_outdated: changed }) + "\n");
    process.exitCode = changed.length ? 1 : 0;
    return;
  }
  for (const target of changed) {
    if (generated.has(target) && existsSync(target) && !managed.includes(target)) {
      throw new Error("Existing file is outside this installation: " + target);
    }
    if (!options.force && existsSync(target)) throw new Error("File already exists: " + target + ". Use --force to upgrade.");
  }
  for (const target of changed) writeAtomic(target, files.get(target));
  if (agyManifest) writeAtomic(...agyManifest);
  if (files.size) writeAtomic(manifestPath, JSON.stringify([...new Set([...managed, ...files.keys()])], null, 2) + "\n");
  process.stdout.write(JSON.stringify({ ok: true, core, hosts: options.hosts, reviewers: options.reviewers }) + "\n");
}

try { main(); } catch (error) {
  process.stderr.write(error.message + "\n");
  process.exitCode = 1;
}
