import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";

export function expandHome(value) {
  if (value === "~") return homedir();
  if (typeof value === "string" && value.startsWith(`~${path.sep}`)) {
    return path.join(homedir(), value.slice(2));
  }
  return value;
}

export function configHome() {
  return path.resolve(expandHome(process.env.PLAN_TANGO_HOME || path.join(homedir(), ".plan-tango")));
}

export function materializedPlansRoot() {
  return path.join(configHome(), "plans");
}

export function defaultPlanDirs(host) {
  if (host === "codex") return [path.join(homedir(), ".codex", "plans"), materializedPlansRoot()];
  return [materializedPlansRoot()];
}

export function legacySlugForPlan(planPath) {
  const raw = path.basename(planPath).replace(/\.md$/i, "");
  return raw.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "plan";
}

export function slugForPlan(planPath) {
  const base = legacySlugForPlan(planPath);
  const identity = createHash("sha256").update(path.resolve(planPath)).digest("hex").slice(0, 12);
  return `${base}-${identity}`;
}

export function previousArtifactPath(planPath, kind) {
  return path.join(path.dirname(path.resolve(planPath)), `${slugForPlan(planPath)}-tango.${kind}`);
}

export function artifactPath(planPath, kind) {
  const canonical = realpathSync(planPath);
  const root = path.join(configHome(), "runs");
  const run = path.join(root, slugForPlan(canonical));
  for (const dir of [root, run]) {
    if (existsSync(dir) && !lstatSync(dir).isDirectory()) throw new Error("Unsafe runtime directory: " + dir);
  }
  const target = path.join(run, kind);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error("Unsafe runtime path: " + target);
  return target;
}

export function ensureRunDirectory(planPath) {
  const dir = path.dirname(artifactPath(planPath, "state.json"));
  mkdirSync(dir, { mode: 0o700, recursive: true });
  return dir;
}

export function legacyArtifactPath(planPath, kind) {
  return path.join(path.dirname(path.resolve(planPath)), `${legacySlugForPlan(planPath)}-tango.${kind}`);
}

export function workspacePath(planPath) {
  return artifactPath(planPath, "workspace");
}
