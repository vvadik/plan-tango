# Final-check capability

Final-check is an optional host extension, not a hardcoded second reviewer in the shared loop.

It may run only when the host provides the capability, `state.settings.final_check === "always"`, and the loop ended in `converged`, `converged-lenient`, or `converged-with-polish`. Its output uses the shared verdict contract.

Claude Code provides this capability through the read-only `plan-tango:plan-final-checker` Opus subagent. A clean result ends `converged-final`. Minor/nit-only findings are advisory and also end `converged-final`. Critical/major findings permit one plan-only corrective pass and exactly one selected-reviewer re-review; disagreement ends `final-check-divergence`. A second Opus loop is never started.

Kimi and Codex hosts support only `final_check=never` in this release. The loader rejects `always` explicitly rather than silently skipping a requested check. A future host-independent final reviewer should use the reviewer registry and the same normalized verdict contract.
