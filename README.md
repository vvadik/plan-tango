# plan-tango

[Russian](README.ru.md) · version 0.8.0 · MIT

plan-tango converges an implementation plan through an external AI review loop: the reviewer finds defects → the current CLI edits **only the plan** → the reviewer checks it again. The loop ends on a clean `ALLOW`, polish-only findings, or a deterministic stop condition.

## Supported combinations

| Current CLI (host/fixer) | Reviewer | Invocation |
|---|---|---|
| Kimi Code | Codex (default) or Kimi | `/skill:plan-tango` |
| Codex | Kimi (default) or Codex | `$plan-tango` |
| Claude Code | Codex (default) or Kimi | `/plan-tango:tango` |

Interactive hosts ask which reviewer to use when `--reviewer` is omitted. Resume keeps the reviewer recorded in the saved state.

## Install

Requirements: Node.js 18+ with `npx`, and installed/authenticated reviewer CLIs (`codex`, `kimi`). No local repository checkout is needed.

Install a release directly from GitHub:

```bash
npx --yes github:vvadik/plan-tango#v0.8.0
```

To install a newer release, replace the tag and add `--force`:

```bash
npx --yes github:vvadik/plan-tango#v0.8.0 --force
```

The installer creates self-contained skills under `~/.agents/skills/plan-tango` and `~/.agents/skills/plan-tango-settings`. Updates replace only these skill directories; `~/.plan-tango` settings and plan state remain untouched. Restart Kimi/Codex after upgrading so they discover the new skill files.

For a source checkout, `node scripts/install.mjs [--force] [--check]` remains available.

Claude Code retains marketplace installation:

```text
/plugin marketplace add vvadik/plan-tango
/plugin install plan-tango@plan-tango
/reload-plugins
```

## Usage

```text
/skill:plan-tango <plan-path> --reviewer codex       # Kimi → Codex
$plan-tango <plan-path> --reviewer kimi              # Codex → Kimi
/plan-tango:tango <slug-or-path> --reviewer codex    # Claude → Codex
```

Without a path, plan-tango uses the current host's active plan, then the newest plan in that host's configured plan directories. If Codex holds the proposed plan only in context, its adapter first materializes the exact Markdown into `~/.plan-tango/plans/<slug>.md`; if that write is restricted, provide an explicit path or approve the write.

For Codex → Kimi inside Codex sandbox, the host must grant Kimi's session storage (`~/.kimi-code` by default) as a writable additional directory and allow network access. This is CLI infrastructure access only; Kimi's reviewer agent still has no write or shell tools.

Common options:

- `--reviewer codex|kimi` — skip interactive selection;
- `--max-iter 1..12` — iteration budget (default 6);
- `--continue-thread` / `--fresh-each` — reuse the reviewer session or run independent audits;
- `--lenient` — stop when no critical/major findings remain;
- `--quiet`, `--verbose-report` — output level;
- `--resume`, `--takeover` — resume state / take over a stale or corrupt lock after inspection;
- `--model <alias>` — model for the selected reviewer;
- Codex-only: `--effort`, `--service-tier`, `--fast`, `--codex-profile`;
- Claude-only: `--final-check` — opt-in Opus sanity-check after convergence.

## Configuration

`PLAN_TANGO_HOME` overrides the settings root; default is `~/.plan-tango`:

```text
config.json                 # shared loop settings
hosts/kimi.json             # default_reviewer, plan_dirs, host defaults, reviewer overrides
hosts/codex.json
hosts/claude.json
reviewers/codex.json        # model, effort, profile, thread mode
reviewers/kimi.json         # model, thread mode
```

Precedence: **CLI > host reviewer override > host > reviewer > shared > built-in default**.

Example `hosts/codex.json`:

```json
{
  "default_reviewer": "kimi",
  "max_iter": 8,
  "reviewers": {
    "kimi": { "thread_mode": "continue" },
    "codex": { "effort": "medium" }
  }
}
```

Use `/skill:plan-tango-settings` in Kimi or `$plan-tango-settings` in Codex. Writes are atomic, backed up, and independently validated. Claude's legacy `~/.claude/plan-tango/config.json` remains a fallback when no new shared config exists.

## Core logic

The reusable `plugins/plan-tango/core/` preserves:

- a shared `ALLOW/BLOCK` verdict contract and severity-ranked findings;
- continue/fresh sessions and a reset prompt to reduce anchor bias;
- pre-edit snapshots and SHA-256 integrity checks;
- per-plan lease locks, resume, and atomic idempotent commits;
- stable finding hashes for stuck/oscillation detection;
- severity-aware convergence so minor/nit findings do not trigger endless polishing;
- regression detection and a hard cap of 12 iterations.

State, ledger, lock, snapshots, and workspace live beside the selected Markdown plan, regardless of the CLI.

## Safety

- Codex always runs with `--sandbox read-only`; config cannot override sandbox or approval policy.
- Kimi uses a dedicated agent profile exposing only `Read`, `Grep`, and `Glob`; Bash, Edit, Write, and delegation are unavailable.
- Only the current host applies fixes, and only to the plan file. A source path mentioned by a finding never becomes an edit target.
- Every terminal path releases an owned lock; a session mismatch never deletes another run's lock.

## Development and diagnostics

```bash
node plugins/plan-tango/core/scripts/doctor.mjs --json
node plugins/plan-tango/core/scripts/run-review.mjs --probe-all
```

`doctor` does not call models. It checks CLI probes, config precedence, parsers, stop conditions, arbitrary paths, lock/workspace/snapshot behavior, and idempotent commits using temporary files.

Structure: `plugins/plan-tango/core/reviewers/` contains execution adapters, `plugins/plan-tango/core/hosts/` contains host UX/editing rules, `plugins/plan-tango/core/references/workflow.md` owns the shared loop, `skills/` contains Kimi/Codex entrypoints, and `plugins/plan-tango/` is the Claude adapter. Add a reviewer by registering one module without changing convergence or resume logic.

History: [CHANGELOG.md](CHANGELOG.md).
