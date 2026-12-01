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

export async function probeReviewer(id, host) {
  const adapter = await getReviewer(id);
  const result = await adapter.probe();
  const version = reviewerVersion(result.version);
  const ready = result.ok && (id === "codex" || qualified(id, host, version));
  return { ...result, ready, ...(result.ok && !ready ? { reason: "reviewer_profile_unverified" } : {}) };
}

export async function probeReviewers(host) {
  return Promise.all(reviewerIds().filter(id => id !== host).map(id => probeReviewer(id, host)));
}
