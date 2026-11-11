# Advanced configuration

## Layers

The settings root is `PLAN_TANGO_HOME` or `~/.plan-tango`. Shared `config.json` holds loop defaults. `hosts/<host>.json` adds `default_reviewer`, `plan_dirs`, common defaults, and optional `reviewers.<id>` overrides. `reviewers/<id>.json` holds adapter defaults.

Precedence is CLI > host reviewer override > host > reviewer > shared > built-in. `load-config.mjs --merge` returns effective values, per-key sources, resolved reviewer, plan directories, and file paths. Unknown keys and invalid values fail before lock acquisition.

Claude's old `~/.claude/plan-tango/config.json` is a fallback only when the new shared config does not exist.

## Thread modes

`continue` reuses the selected reviewer's session and adds a reset block from iteration 2. `fresh` creates an independent session each iteration. Codex uses `codex exec resume <id>`; Kimi uses `kimi --session <id>`. A recognized lost-session error permits one fresh retry and updates the saved id.

If a Kimi version does not expose a stable session id in `stream-json`, its adapter returns `continue_unsupported`; use fresh mode. Plan-tango never guesses the latest session from a session list.

## Codex settings

`model`, `effort`, `service_tier`, `codex_profile`, and `extra_codex_config` map to Codex CLI options. Profile is loaded first, extra `-c` overrides follow, and canonical effort/model/tier are emitted last. The read-only sandbox is always enforced. `fast` is an alias for `service_tier=fast` and may incur higher provider cost.

Set `PLAN_TANGO_DEBUG_CODEX_ARGS=1` only in a local debugging wrapper if needed; normal output keeps diagnostics bounded. `PLAN_TANGO_WRAPPER_VERBOSE=1` or `--verbose-output` includes raw response fields for clean verdicts.

## Kimi settings

`model` maps to `kimi --model`. The reviewer agent path is owned by plan-tango and cannot be replaced by user config. Arbitrary launch args and permission modes are intentionally unsupported.

## Review timeouts

`PLAN_TANGO_REVIEW_TIMEOUT_MS` optionally terminates a stuck reviewer process after the specified milliseconds. Zero/unset preserves the no-timeout default. A timeout returns a structured reviewer error rather than silently applying findings.

## Final check

`final_check` is `never` by default. Claude accepts `always`/`--final-check` for its Opus extension. Kimi and Codex hosts reject `always` in this release instead of pretending a host-independent final checker exists. Removed values `auto`/`force` and old final-check flags remain hard errors.

## Updates and diagnostics

`update_check` controls automatic update notices. `PLAN_TANGO_REVIEW_TIMEOUT_MS` and `PLAN_TANGO_WRAPPER_VERBOSE` do not change review semantics. Run `core/scripts/doctor.mjs --json` for model-free diagnostics; use real reviewer calls only for end-to-end verification.
