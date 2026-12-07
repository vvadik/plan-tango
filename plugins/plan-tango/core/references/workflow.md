# Shared plan-tango workflow

The host adapter supplies `CORE` (absolute core directory), `HOST`, and the raw invocation arguments. Replace angle-bracket placeholders below with resolved absolute paths. Never edit repository code: the only user-content edit target is the selected plan file.

## Arguments and reviewer selection

Supported common arguments: optional plan path/slug, `--reviewer codex|opencode|agy`, `--max-iter N`, `--lenient`, `--resume`, `--takeover`, `--continue-thread`, `--fresh-each`, `--quiet`, `--verbose-report`. Codex reviewer also accepts `--effort`, `--model`, `--service-tier`, `--fast`, `--codex-profile`. OpenCode accepts `--model <provider/model[#variant]>`. Antigravity accepts `--model` and `--effort`.

Build the CLI JSON expected by `load-config.mjs`; use underscores in keys and the synthetic boolean flags `final_check_flag`, `continue_thread`, `fresh_each`, `fast`, `verbose_report_flag`. Reject unknown flags before init.

Before init, run:

```bash
node <CORE>/scripts/run-review.mjs --probe-all --host <HOST> --directory <confirmed-checkout>
node <CORE>/scripts/load-config.mjs --merge --host <HOST> --cli '<CLI_JSON>'
```

A reviewer is `ready` only when it can start in that checkout. The OpenCode probe checks loopback, a private server and the effective profile there; without `--directory` it reports the binary alone, with `server: not_checked` in `checks`.

If `--reviewer` was supplied, use it. Otherwise use the host adapter's native question mechanism to select a probed reviewer. Recommend `default_reviewer` from the loader. Do not silently choose in an interactive run. In a non-interactive context require `--reviewer` or an explicit host default. On resume, selection must match the saved reviewer; init enforces this.

## Init

```bash
node <CORE>/scripts/init.mjs \
  --host <HOST> --reviewer <REVIEWER> --repo-root <confirmed-checkout> --cli '<CLI_JSON>' \
  [--plan-arg <path-or-slug>] [--active-plan <absolute-path>] \
  [--resume] [--takeover]
```

On `ok:false`, print `error` and stop. If `lock_acquired:true`, release that lock using the returned plan path. On success bind `state`, `state_path`, `plan_path`, `repo_root`, `slug`, `workspace_path`, and `lock_session_id`. Runtime decisions use `state.settings`; only update-check uses fresh top-level `settings`. Print all warnings.

If `plan_file_refs_missing_fraction > 0.5` and at least four refs exist, show the missing refs and ask whether to continue, abort, or restart from the correct repository. Do not burn reviewer calls before resolving this warning.

## Review loop

While `N = state.iter + 1` is at most `state.settings.max_iter`:

1. Compute `plan_path` SHA-256 with `plan-paths.mjs --hash`. If it differs from `state.last_known_plan_hash`, stop with `external-modification`; do not call the reviewer.
2. Snapshot with `snapshot.mjs --plan <plan_path> --iter <N>`.
3. Build iteration artifacts. `reviewer_session` is `state.reviewer_session_id ?? state.codex_thread_id ?? null`. Pass only the selected reviewer's settings, as described in the registry. In fresh mode pass a null session ID.

   ```bash
   node <CORE>/scripts/prepare-iter.mjs \
     --slug <slug> --iter <N> --host <HOST> --reviewer <REVIEWER> \
     --plan <plan_path> --repo-root <repo_root> \
     --thread-mode <state.settings.thread_mode> --resume-thread-id <reviewer_session> \
     --state-settings '<REVIEWER_SETTINGS_JSON>' --workspace <workspace_path> \
     --template <CORE>/references/review-prompt-template.md
   ```

4. Run `node <CORE>/scripts/run-review.mjs --reviewer <REVIEWER> <iterN.params.json>`. Add `--verbose-output` when verbose report needs raw text.
5. On `ERROR`, print reason and diagnostics, then stop. Authentication errors must name the reviewer's login command. OpenCode results carry `checks` with one status per stage (`cli`, `auth`, `bind`, `server`, `connect`, `server_version`, `catalog`, `model`, `profile`, `provider_request`, `server_stop`) and a `message` that names the failed stage; print that message as is. Do not retry with wider permissions, another server or another model. On `MALFORMED`, record the attempt and stop. A further request requires an explicit new attempt.
6. For a valid verdict, pass `{plan_path, findings}` to `apply-fixes.mjs` on stdin. Read `classified`, `edit_plan`, `ledger_template`, and `advisory_plan`.
7. Call `evaluate-stop.mjs` on stdin with:

   ```json
   {"verdict":"ALLOW|BLOCK","findings":[],"classified":[],"settings":{"severity_aware":true,"lenient":false,"max_iter":6},"current_iter":1,"history":[],"prev_severity_counts":{}}
   ```

   Use prior-iteration history only and previous ledger severity counts. Follow the returned action/status exactly:
   - `converged`, `converged-with-polish`, `converged-lenient`: stop. For polish statuses save deduped `advisory_plan` in `state.polish_advisory`, set `polish_only_terminal:true`, and record advisory ledger entries without editing the plan.
   - `manual-required`, `oscillating`, `stuck`, `regressed`: stop and show the relevant findings/snapshot guidance.
   - `max-iter-reached`: ask the host user whether to add up to the hard cap 12, stop, or abort. Apply the selected branch; never exceed 12.
   - `continue`: apply findings and commit below.

8. Apply only `auto` edit-plan items, severity order critical → major → minor → nit. Re-read the plan before every finding. Use `location_hint` or quoted evidence to find a unique anchor, interpret `suggested_fix`, and make the smallest plan-only Edit. Missing, ambiguous, or clobbered anchors become `deferred`; never edit a path mentioned in the finding itself. Deferred/advisory-only iterations still commit.
9. Record the iteration through the deterministic ledger helper. Pipe `{plan_path, run_id:state.run_id, iter:N, attempt, iteration_kind:"normal", response, entries}` to `node <CORE>/scripts/ledger.mjs`; `entries` comes from `ledger_template` with actual apply actions. Attempt starts at 1 and increments for each retry of the same run/iteration. The helper derives severity counts, distinguishes runs and attempts, clears a previous run's stale final status, writes atomically, and refuses to record the same result twice. Use it for terminal and error rows too, with optional `final_status`; never hand-roll ledger JSON.
10. Commit the applied iteration:

    ```bash
    printf '%s' '<JSON>' | node <CORE>/scripts/commit-iter.mjs
    ```

    Input: `{state_path, iter:N, plan_path, finding_hashes, verdict, reviewer_session_id:response.session_id, lock:{slug, session_id:lock_session_id}, history_window:3}`. Treat `iter_already_committed` as success; any other refusal is terminal. Refresh `state` from disk after commit.

## Summary and cleanup

Always print final status, iteration/reviewer call counts, plan size delta, state/ledger paths, and caught findings. Add convergence table/narrative only for `verbose_report`; add polish advisories when present. Use the user's language and name the actual reviewer, not Codex by default.

Release an acquired lock on every exit:

```bash
node <CORE>/scripts/lock.mjs release --slug <slug> --session <lock_session_id> --plan <plan_path>
```

On session mismatch, warn without deleting another run's lock. On successful convergence, clean up with `workspace.mjs cleanup --slug <slug> --plan <plan_path>`; preserve failed-run workspaces for diagnostics. Keep state, ledger, and snapshots for resume/audit.
