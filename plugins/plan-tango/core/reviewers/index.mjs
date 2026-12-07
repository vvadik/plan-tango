import { qualified, reviewerVersion } from "./qualified.mjs";

const ADAPTERS = Object.freeze({
  codex: "./codex.mjs",
  opencode: "./opencode.mjs",
  agy: "./agy.mjs",
});

export function reviewerIds() {
  return Object.keys(ADAPTERS);
}

export async function getReviewer(id) {
  if (id === "kimi") throw Object.assign(new Error("Kimi was removed"), { reason: "removed_reviewer" });
  const modulePath = Object.hasOwn(ADAPTERS, id) && ADAPTERS[id];
  if (!modulePath) throw Object.assign(new Error(`Unknown reviewer: ${id}. Available: ${reviewerIds().join(", ")}`), { reason: "unknown_reviewer" });
  return import(modulePath);
}

// A reviewer is ready when its binary is accepted for the pair and the adapter's own
// environment checks pass in the given checkout. For OpenCode a version string alone
// says nothing, so loopback, the private server and the effective profile are probed.
export async function probeReviewer(id, host, directory) {
  const adapter = await getReviewer(id);
  const result = await adapter.probe(directory ? { directory } : undefined);
  const version = reviewerVersion(result.version);
  const accepted = id === "codex" || qualified(id, host, version);
  const checks = result.checks || {};
  const environment = ["bind", "server", "connect", "server_version", "profile"].every(stage => checks[stage] !== "fail");
  const ready = result.ok && accepted && environment;
  const reason = !accepted ? "reviewer_profile_unverified" : result.reason || "reviewer_unavailable";
  return { ...result, ready, ...(result.ok && !ready ? { reason } : {}) };
}

export async function probeReviewers(host, directory) {
  return Promise.all(reviewerIds().filter(id => id !== host).map(id => probeReviewer(id, host, directory)));
}
