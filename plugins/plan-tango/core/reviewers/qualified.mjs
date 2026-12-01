// Enable only after the full host/platform/profile acceptance suite passes.
const accepted = Object.freeze({
  opencode: [
    Object.freeze({ host: "codex", platform: "darwin", version: "2.3.2" }),
    Object.freeze({ host: "agy", platform: "darwin", version: "2.3.2" }),
  ],
  agy: [
    Object.freeze({ host: "codex", platform: "darwin", version: "1.5.16" }),
    Object.freeze({ host: "opencode", platform: "darwin", version: "1.5.16" }),
  ],
});

export function reviewerVersion(output) {
  return output?.match(/(?:^|\s)v?(\d+\.\d+\.\d+)(?=\s|$)/)?.[1] ?? null;
}

export function qualified(reviewer, host, version, protocol = "text-v1") {
  return accepted[reviewer]?.some((entry) =>
    entry.host === host && entry.platform === process.platform && entry.version === version && (protocol === "text-v1" || entry.protocols?.includes(protocol)));
}
