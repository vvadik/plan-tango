---
name: plan-tango
description: Converge an implementation plan through an external AI reviewer. Use from Kimi or Codex to choose Codex or Kimi as reviewer, apply plan-only fixes in the current CLI, and repeat until ALLOW or a deterministic stop condition.
---

Run the shared plan-review loop using the arguments supplied with this invocation.

1. Resolve `SKILL_DIR` as the directory containing this file. Set `CORE=<SKILL_DIR>/core` when that directory exists; in a source checkout use `<SKILL_DIR>/../../plugins/plan-tango/core`.
2. Identify the current host: `kimi` inside Kimi Code, `codex` inside Codex. Read `<CORE>/hosts/<host>.md` and `<CORE>/references/workflow.md` before any mutation.
3. Follow the host adapter and shared workflow exactly. The current CLI is the orchestrator/fixer; the selected external CLI is read-only reviewer.
4. If no reviewer flag was supplied, ask at the start using the host's native question mechanism. Defaults: Kimi → Codex and Codex → Kimi.

The plan file is the only user document the orchestrator may edit. Never modify implementation files during this skill.
