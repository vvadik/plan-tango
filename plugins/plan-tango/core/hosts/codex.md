# Codex host adapter

Set `HOST=codex`. Invoke the skill as `$plan-tango`. Use an explicit plan path or a host-exposed active plan path when available.

If the current proposed plan exists only in Codex context, materialize its exact Markdown once into `~/.plan-tango/plans/<slug>.md` (honour `PLAN_TANGO_HOME`) before init, then treat that file as the sole source of truth. If the current mode forbids the write, ask for permission or an explicit existing plan path; do not bypass plan-mode controls or reconstruct the plan from a summary.

Use native `request_user_input` for reviewer selection and other decisions when available. Otherwise ask one concise chat question and wait. Interactive runs without `--reviewer` must not silently choose a reviewer.

Apply findings only to `plan_path` with Codex file-editing tools. Reviewer Kimi remains a separate read-only CLI process; the current Codex is the fixer.

A sandboxed Codex host must permit Kimi's own session storage and network. Grant `KIMI_CODE_HOME` (default `~/.kimi-code`) as a writable additional directory and enable workspace network access; this does not add write tools to the reviewer agent. If Kimi exits nonzero with `EMFILE`, rerun the reviewer command in the host shell after `ulimit -n 4096`. Do not repeat a successful review merely because its stderr contains watcher noise. Surface the adapter's hint on actual failures.

In a noninteractive Codex run, stop with `max-iter-reached` and a final report at the configured cap. Do not claim to await a future user choice after releasing the lock.

Final check is unsupported in this release; keep `final_check=never`.
