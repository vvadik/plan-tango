---
name: tango
description: "Auto-converge the active plan with a selectable external CLI reviewer. Runs review → plan-only fixes → re-review until ALLOW or a deterministic stop. Invoked as /plan-tango:tango."
argument-hint: "[plan-path-or-slug] [--reviewer codex|kimi] [--max-iter N] [--effort <e>] [--model <m>] [--lenient] [--final-check] [--resume] [--takeover] [--quiet] [--verbose-report]"
allowed-tools:
  - Read
  - Edit
  - Write
  - Bash
  - Glob
  - Task
  - AskUserQuestion
---

Set `HOST=claude` and `CORE=${CLAUDE_PLUGIN_ROOT}/core`.

Read `<CORE>/hosts/claude.md` and `<CORE>/references/workflow.md`, then execute that shared workflow with the supplied `$ARGUMENTS`. Preserve the active Claude plan file and existing command behavior. The current Claude session applies all plan edits; the selected reviewer CLI is read-only.

Use the Claude final-check extension only when explicitly enabled. Do not edit implementation files.
