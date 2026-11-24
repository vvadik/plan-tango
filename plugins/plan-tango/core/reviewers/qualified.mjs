// Enable only after the full host/platform/profile acceptance suite passes.
const accepted = Object.freeze({
  opencode: [],
  agy: [],
});

export function qualified(reviewer, host, version, protocol = "text-v1") {
  return accepted[reviewer]?.some((entry) =>
    entry.host === host && entry.platform === process.platform && entry.version === version && (protocol === "text-v1" || entry.protocols?.includes(protocol)));
}
