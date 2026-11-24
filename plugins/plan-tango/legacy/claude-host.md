# Claude host adapter

Set `HOST=claude`. Preserve `/plan-tango:tango` and the active plan path supplied by Claude plan mode. Use `AskUserQuestion` for reviewer selection when `--reviewer` is absent; the default remains Codex.

Apply findings with `Edit` against the active plan file only. Runtime artifacts remain beside that plan. Existing `~/.claude/plan-tango/config.json` is a legacy fallback when no shared `~/.plan-tango/config.json` exists.

Claude provides the optional final-check capability. When enabled and eligible, spawn `plan-tango:plan-final-checker` with `{plan_path, repo_root, mode:"full"}`. Parse its text with `<CORE>/scripts/parse-verdict.mjs --from-text`; retry one malformed response. Clean or minor/nit-only results end `converged-final`. For critical/major findings, snapshot as `final-fix`, apply plan-only fixes, and run exactly one selected-reviewer re-review. ALLOW ends `converged-final`; BLOCK ends `final-check-divergence`; do not run another Opus check.
