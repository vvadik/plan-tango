---
name: plan-tango-settings
description: Configure plan-tango defaults for the current host CLI or for Codex/Kimi as reviewer, preserving existing settings and validating atomic writes.
---

Configure plan-tango for the current Kimi or Codex host.

1. Resolve `CORE` as `<SKILL_DIR>/../plan-tango/core` in an installed skill set, or `<SKILL_DIR>/../../plugins/plan-tango/core` in a source checkout. Read `<CORE>/scripts/load-config.mjs` usage from `node <CORE>/scripts/load-config.mjs --help`.
2. Ask through the host-native question tool whether to edit current-host defaults or reviewer defaults. For host defaults, ask `default_reviewer`, `max_iter`, `thread_mode`, `quiet`, and `severity_aware`. For reviewer defaults, select Codex or Kimi and edit only fields supported by that adapter.
3. Read the existing target under `PLAN_TANGO_HOME` (default `~/.plan-tango`): `hosts/<host>.json` or `reviewers/<reviewer>.json`. Preserve all existing fields and `reviewers` overrides not being edited. Show the proposed diff and ask for confirmation.
4. Write the candidate to a temporary JSON file beside the target. Validate and atomically install it with:

   ```bash
   node <CORE>/scripts/write-config.mjs --file <temp-file> --scope host --host <host>
   node <CORE>/scripts/write-config.mjs --file <temp-file> --scope reviewer --reviewer <reviewer>
   ```

Never write secrets into these files. Never expose reviewer sandbox/permission overrides. On cancellation or validation failure leave the live config unchanged.
