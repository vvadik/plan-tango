# plan-tango invariants

## Plan-only edits

The current host is the sole fixer. Every `Edit` targets the resolved `plan_path`; implementation files are never edited by the skill. `apply-fixes.mjs` sets every `edit_plan[].file_path` to that path by construction. Runtime state, ledger, locks, snapshots, and workspace artifacts are managed separately beside the plan.

## Read-only reviewers

Codex always receives the literal `--sandbox read-only`. Sandbox and approval overrides are rejected from `extra_codex_config`, and the explicit CLI sandbox argument cannot be replaced by reviewer config.

Kimi always starts with `core/agents/kimi-reviewer.md`. Its tool allowlist contains only `Read`, `Grep`, and `Glob`, and `subagents` is empty. This is required because Kimi non-interactive `-p` mode otherwise uses auto permissions. Resumed Kimi sessions retain the bound read-only agent; no agent-file override is needed or allowed on resume.

## State and reviewer identity

State schema 2 records `run_id`, `host`, `reviewer`, canonical `plan_path`, and `reviewer_session_id`. Artifact slugs combine a readable basename with a hash of the canonical plan path, preventing collisions between similar names. Resume must use the original reviewer and match both plan identity and `last_known_plan_hash`. Switching reviewers requires a new run. Legacy Codex state and ledger remain readable through compatibility aliases and migrate to path-scoped names on resume.

Before every review, SHA-256 of the plan must equal `last_known_plan_hash`. An external edit terminates the loop instead of being overwritten.

## Locking

One lease-lock exists per concrete plan path. Acquire happens before other runtime writes. Refresh requires the same lock session and happens before atomic state commit. Release happens on every terminal path only for the owned session; mismatches never delete another run's lock. Dead same-host PIDs and the 30-minute TTL permit stale recovery; corrupt takeover requires explicit `--takeover`.

## Convergence

`evaluate-stop.mjs`, not the LLM, computes severity counts and stop decisions. `commit-iter.mjs`, not the LLM, performs atomic post-iteration bookkeeping and rejects duplicate commits. Stable finding hashes support stuck/oscillation detection. Iteration budget never exceeds 12. Severity-aware mode treats a minor/nit-only BLOCK as terminal and records advisory findings without editing the plan.

## Portability and configuration

Explicit Markdown plans may live outside any CLI-specific plan directory. Artifact paths derive from the canonical plan path. Newest-plan fallback is scoped to the current host; resume never uses newest. Config cannot weaken reviewer security. All structured config and state writes are atomic and validated.
