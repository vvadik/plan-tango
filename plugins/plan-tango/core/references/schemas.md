# plan-tango schemas

All runtime artifacts are siblings of the selected plan. For `<plan-dir>/<slug>.md`, state is `<plan-dir>/<slug>-tango.state.json`, ledger is `<plan-dir>/<slug>-tango.ledger.json`, and workspace is `<plan-dir>/<slug>-tango.workspace/`.

## state.json

```json
{
  "schema_version": 2,
  "run_id": "<uuid>",
  "host": "kimi | codex | claude",
  "reviewer": "codex | kimi",
  "plan_path": "<canonical absolute path>",
  "iter": 0,
  "original_plan_hash": "<sha256>",
  "last_known_plan_hash": "<sha256>",
  "last_verdict": null,
  "updated_at": "<ISO-8601>",
  "findings_history": [[], [], []],
  "settings": {
    "max_iter": 6,
    "thread_mode": "continue",
    "final_check": "never",
    "lenient": false,
    "quiet": false,
    "severity_aware": true,
    "verbose_report": false,
    "update_check": true,
    "model": null,
    "effort": "high",
    "service_tier": null,
    "codex_profile": null,
    "extra_codex_config": []
  },
  "settings_sources": {"max_iter": "default"},
  "repo_root": "<absolute path>",
  "reviewer_session_id": null,
  "reviewer_version": "<CLI version>",
  "polish_only_terminal": false,
  "polish_advisory": []
}
```

`iter` counts committed corrective iterations. `findings_history` is a rolling three-iteration window used by stop detection. Settings and reviewer are fixed for resume. Legacy `codex_thread_id` is accepted and normalized to `reviewer_session_id`; legacy states default to reviewer `codex`.

## iter params

`prepare-iter.mjs` writes `iter<N>.params.json`:

```json
{
  "reviewer": "codex | kimi",
  "prompt_file": "<workspace>/iterN.prompt.md",
  "repo_root": "<absolute path>",
  "iter": 1,
  "slug": "plan-slug",
  "output_last_message_file": "<workspace>/iterN.last-message.txt",
  "settings": {},
  "thread_mode": "continue",
  "resume_thread_id": null
}
```

Codex settings contain only `effort`, `model`, `service_tier`, `codex_profile`, and `extra_codex_config`. Kimi settings contain only `model`. Resume id and reset block are emitted only in continue mode at iteration 2 or later with a saved session id.

## Reviewer result

Every adapter returns the same shape through `run-review.mjs`:

```json
{
  "verdict": "ALLOW | BLOCK | ERROR | MALFORMED",
  "summary": "<one line for ALLOW/BLOCK>",
  "findings": [],
  "reviewer": "codex | kimi",
  "session_id": "<session id or null>",
  "fallback_to_fresh": false,
  "last_message_path": "<absolute path>",
  "reviewer_seconds": 12.5,
  "reviewer_stderr_tail": "",
  "exit_code": 0,
  "attempts": 1,
  "retried_empty": false,
  "warnings": []
}
```

On `ERROR`/`MALFORMED`, `reason` is required; diagnostics may include `raw_output_excerpt`, `raw_final_message`, and `raw_stdout`. Codex compatibility output also includes `codex_seconds`, `codex_stderr_tail`, and accepts `codex_thread_id` at commit.

Each finding has:

```json
{
  "n": 1,
  "severity": "critical | major | minor | nit",
  "title": "<short title>",
  "location": "<plan section or anchor>",
  "problem": "<defect>",
  "fix": "<suggested plan correction>"
}
```

## ledger.json

```json
{
  "slug": "plan-slug",
  "iterations": [
    {
      "run_id": "<uuid>",
      "iter": 1,
      "attempt": 1,
      "iteration_kind": "normal | final-fix | final-check-advisory",
      "verdict": "BLOCK",
      "reviewer": "kimi",
      "reviewer_seconds": 12.5,
      "session_id": "<session id>",
      "fallback_to_fresh": false,
      "findings_count": 1,
      "severity_counts": {"critical": 0, "major": 1, "minor": 0, "nit": 0},
      "entries": [
        {
          "hash": "<finding hash>",
          "severity": "major",
          "action": "applied | deferred | manual | advisory | build_script_failed | error",
          "note": "<optional>",
          "suggested_fix": "<optional>",
          "edit_summary": "<optional>"
        }
      ]
    }
  ],
  "final_status": "<terminal status>"
}
```

## apply-fixes output

`apply-fixes.mjs` is a pure classifier. Given `{plan_path, findings}`, it returns `classified`, `edit_plan`, `ledger_template`, `advisory_plan`, and a constant plan-only `invariant_summary`. Every edit target is `plan_path`; a file mentioned in finding text never becomes a target. Finding identity is the SHA-1 prefix of normalized `severity :: title` (fallback: problem prefix).

## commit-iter input/output

Input:

```json
{
  "state_path": "<absolute path>",
  "iter": 1,
  "plan_path": "<absolute path>",
  "finding_hashes": ["hash"],
  "verdict": "BLOCK",
  "reviewer_session_id": "<id>",
  "fallback_to_fresh": false,
  "lock": {"slug": "plan-slug", "session_id": "<lock session>"},
  "history_window": 3
}
```

The helper refreshes the lock first, recomputes plan hash, updates history/session/iter/time, and atomically writes state. Repeating the same iteration returns `{ok:false, reason:"iter_already_committed"}` without a second history push. Out-of-sequence and lock-refusal results must stop the loop.

## evaluate-stop input/output

Input contains `verdict`, current `findings`, `classified`, `{severity_aware,lenient,max_iter}` settings, `current_iter`, prior-only `history`, optional `prev_severity_counts`, and `fresh_thread_fallback`.

Output is `{ok:true, action:"continue"|"break", status, reason, human_note}`. Priority is clean convergence → polish-only → manual/deferred blocking → lenient → oscillation → stuck → regression → max-iter → continue. A fresh-session severity increase suppresses regression because it may reflect a more thorough independent reviewer.
