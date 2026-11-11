# Final report format

Use the user's language. Name the actual host and reviewer rather than hardcoding Claude or Codex.

## Required summary

1. One-line completion header.
2. Stats: final status, committed iterations, reviewer call count and total seconds, malformed retries, plan size delta, snapshot count, state and ledger paths.
3. Numbered findings from ledger actions `applied`, `deferred`, and `manual`, ordered critical → major → minor → nit. Cap the visible list around 12 and refer to ledger for the remainder.

## Optional verbose sections

When `verbose_report=true`, add a per-iteration table (`iter`, verdict, critical, major, minor, nit) and a short convergence narrative. Use `—` for counts on ERROR/MALFORMED rows. Explain where blocking findings disappeared or which finding pattern caused stuck/oscillation/regression.

## Polish advisory

When `polish_only_terminal=true` and advisories exist, explain that only minor/nit findings remain and severity-aware convergence intentionally did not apply them. List severity, title, location, and suggested fix for each advisory. These are recommendations, not applied edits.

## Quiet mode

`quiet` suppresses per-iteration progress, not errors, decisions, or the final report. Host-native tool panels are controlled by the host CLI, not by plan-tango.
