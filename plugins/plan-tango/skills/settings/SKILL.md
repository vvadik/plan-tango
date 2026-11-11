---
name: settings
description: "Interactively edit Claude-specific plan-tango defaults and Codex reviewer overrides in ~/.plan-tango/hosts/claude.json. Invoked as /plan-tango:settings."
allowed-tools:
  - Read
  - Write
  - Bash
  - AskUserQuestion
---

Set `CORE=${CLAUDE_PLUGIN_ROOT}/core`. Edit Claude's host config, never the legacy `~/.claude/plan-tango/config.json` after a shared config exists.

## Load effective settings

```bash
node "${CLAUDE_PLUGIN_ROOT}/core/scripts/load-config.mjs" --merge --host claude --reviewer codex --cli '{}'
```

Use `merged` as current values. The loader already accounts for defaults, shared config, legacy fallback, host config, and reviewer config. If an existing file is invalid, show its error and offer to replace the Claude host config from built-in defaults; do not silently discard a file or attempt recovery from CLI-originated errors.

Read the current `~/.plan-tango/hosts/claude.json` if present (honour `PLAN_TANGO_HOME`). Preserve unknown-to-this-wizard but schema-valid host fields, all other reviewer overrides, and Codex fields not explicitly changed.

## Ask and build

Use `AskUserQuestion` in batches of at most four. Ask for:

- `default_reviewer`: Codex (recommended when current) or Kimi;
- `max_iter`: integer 1..12;
- `thread_mode`: continue or fresh;
- `final_check`: never or always;
- `quiet` and `severity_aware`: booleans;
- Codex reviewer `effort`: high/medium/low/xhigh, with Other for schema-valid values.

Preserve `model`, `codex_profile`, `service_tier`, `extra_codex_config`, `lenient`, `verbose_report`, and `update_check` from effective settings unless the user explicitly asks to change them.

Build a host-shaped candidate:

```json
{
  "default_reviewer": "codex",
  "max_iter": 6,
  "thread_mode": "continue",
  "final_check": "never",
  "quiet": false,
  "severity_aware": true,
  "lenient": false,
  "verbose_report": false,
  "update_check": true,
  "reviewers": {
    "codex": {
      "model": null,
      "effort": "high",
      "service_tier": null,
      "codex_profile": null,
      "extra_codex_config": []
    }
  }
}
```

Merge this with the existing host object rather than replacing unrelated settings. Show a diff and ask once for confirmation.

## Validate and write

Write the candidate to a temporary JSON file beside the target, then call:

```bash
node "${CLAUDE_PLUGIN_ROOT}/core/scripts/write-config.mjs" --file "<temp-file>" --scope host --host claude
```

The writer validates every reviewer override and the selected default, backs up an existing host config, and atomically renames the candidate. On cancellation or any failure, leave the live config untouched. Confirm the returned path and backup, then rerun the loader to show effective settings.

The wizard writes only under `PLAN_TANGO_HOME` (default `~/.plan-tango`) and never edits plans, repository code, or legacy Claude config.
