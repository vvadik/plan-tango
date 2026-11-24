# Antigravity CLI host

Set HOST=agy. Use the explicit Markdown or confirm the plan under the current conversation's Artifact Directory Path. Use ask_question to choose an available external reviewer. For file changes use edit_file only after rereading the canonical plan and confirming exactly one match for the target.

When Standard Sandbox blocks a core command, request approval for that individual launcher invocation. Propagate host_permission_denied if approval is unavailable. Keep staging outside the checkout, in a private scratch directory of the current conversation or in a verified writable temp directory.

Use CORE/scripts/stages.mjs for the grouped cycle. Call setup with --host agy, --reviewer, --repo-root and the plan arguments. For reviewer settings, stage one private JSON file with mode 0600 and pass --input-file plus --staging-root. Use the returned canonical plan path and lock_session_id.

Call review with --plan and --session. If status is edit_required, use only the returned ranges and before text. Defer entries that lack a unique anchor or overlap. Call finalize with --plan, --session, --applied (comma-separated finding hashes) and --deferred (comma-separated hash:reason values). Omit an empty list. Supported reasons are anchor_missing, ambiguous_anchor, overlapping_edit, permission_denied and user_skipped. Repeat review on continue. Any other status ends the cycle or requires the user's attention. Preserve pending edit diagnostics if finalize is blocked.
