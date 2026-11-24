export const cliIds = Object.freeze(["codex", "opencode", "agy"]);
export const isCli = (id) => cliIds.includes(id);

export const reviewerDefaults = Object.freeze({
  codex: Object.freeze({ model: null, effort: "high", thread_mode: "continue",
    service_tier: null, codex_profile: null, extra_codex_config: [] }),
  opencode: Object.freeze({ model: null, thread_mode: "fresh" }),
  agy: Object.freeze({ model: null, effort: null, thread_mode: "fresh", output_protocol: "text-v1" }),
});

export function validateReviewerSettings(id, settings) {
  const defaults = reviewerDefaults[id];
  if (!isCli(id)) return { error: "unknown_reviewer", detail: "Unknown reviewer " + id };
  const invalid = (key) => ({ error: "invalid_value", field: key, detail: "Invalid " + key + " for " + id });
  for (const [key, value] of Object.entries(settings)) {
    if (!Object.hasOwn(defaults, key)) return { error: "config_unknown_key", field: key, detail: key + " is not supported by " + id };
    if (key === "thread_mode" && !(value === "fresh" || (id === "codex" && value === "continue"))) return invalid(key);
    if (key === "model" && value !== null && (typeof value !== "string" || !value.trim() ||
        (id === "opencode" && !/^[^/#\s]+\/[^#\s]+(?:#[^/\s#]+)?$/.test(value)))) return invalid(key);
    if (key === "effort") {
      const efforts = id === "agy" ? [null, "low", "medium", "high", "xhigh", "max"] : ["none", "minimal", "low", "medium", "high", "xhigh"];
      if (!efforts.includes(value)) return invalid(key);
    }
    if (key === "service_tier" && ![null, "fast", "flex"].includes(value)) return invalid(key);
    if (key === "codex_profile" && value !== null && (typeof value !== "string" || !/^[\w.-]+$/.test(value))) return invalid(key);
    if (key === "extra_codex_config" && (!Array.isArray(value) ||
        value.some(entry => typeof entry !== "string" ||
          !/^(model|model_reasoning_effort|service_tier)\s*=\s*"[\w./:-]+"$/.test(entry)))) return invalid(key);
    if (key === "output_protocol" && !["text-v1", "schema-v1"].includes(value)) return invalid(key);
  }
  return null;
}
