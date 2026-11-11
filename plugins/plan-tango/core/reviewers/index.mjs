const ADAPTERS = Object.freeze({
  codex: "./codex.mjs",
  kimi: "./kimi.mjs",
});

export function reviewerIds() {
  return Object.keys(ADAPTERS);
}

export async function getReviewer(id) {
  const modulePath = ADAPTERS[id];
  if (!modulePath) throw Object.assign(new Error(`Unknown reviewer: ${id}. Available: ${reviewerIds().join(", ")}`), { reason: "unknown_reviewer" });
  return import(modulePath);
}

export async function probeReviewers() {
  return Promise.all(reviewerIds().map(async (id) => (await getReviewer(id)).probe()));
}
