---
name: plan-tango-settings
description: Configure the Plan Tango host, reviewer and model.
---

Use the shared core from the adjacent plan-tango skill. Read its advanced-config reference. Inspect the current configuration and show the proposed changes. Separate common options from reviewer-specific options. For OpenCode, invoke opencode-models.mjs with --repo-root and optional --filter, then offer a compact selection of provider, model and variant or accept a complete route.

Use write-config.mjs with an explicit scope and a candidate JSON file. The writer validates settings before replacing the target. Preserve unrelated fields and show migration diagnostics.
