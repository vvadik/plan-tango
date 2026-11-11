# Kimi host adapter

Set `HOST=kimi`. Use the active plan path from the current plan-mode system reminder when no path argument is supplied. If none exists, allow the shared newest-plan lookup or ask for an explicit path. Do not select an arbitrary plan from another CLI.

Use `AskUserQuestion` for reviewer selection, wrong-worktree warnings, max-iter continuation, and manual decisions. `AskUserQuestion` is mandatory for interactive reviewer selection when `--reviewer` is absent; recommend the configured default and include only available reviewers.

Apply findings with Kimi `Edit` against `plan_path` only. Use `Read` before each edit and `Grep` to verify anchors. Plan mode permits the active plan edit; runtime artifacts are written by core scripts. Do not use Never Ask/auto mode to bypass questions.

Final check is unsupported in this release; keep `final_check=never` and surface the loader's error if the user requests `--final-check`.
