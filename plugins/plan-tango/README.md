# plan-tango for Claude Code

[Universal documentation](../../README.md) · [Russian](../../README.ru.md)

Claude Code remains a supported plan-tango host. The current Claude session edits the active plan; Codex or Kimi runs as a read-only external reviewer.

## Install and run

```text
/plugin marketplace add vvadik/plan-tango
/plugin install plan-tango@plan-tango
/reload-plugins
/plan-tango:tango [slug-or-path] [--reviewer codex|kimi]
```

The active Claude plan path takes precedence, followed by an explicit path/slug and the newest plan under `~/.claude/plans`. Runtime artifacts remain beside the plan. Existing `~/.claude/plan-tango/config.json` is read as a legacy fallback.

Claude retains its optional `--final-check`: after convergence, a read-only Opus subagent performs one sanity check. Critical/major findings allow one plan-only corrective pass and one external reviewer re-check. Final-check is off by default and is not exposed as a Kimi/Codex host capability in this release.

See the root documentation for reviewer selection, layered settings, safety, resume, and diagnostics. The shared implementation is in `core/`; files under this plugin's `skills/tango/scripts/` are compatibility entrypoints.
