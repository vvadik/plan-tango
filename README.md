# Plan Tango

Plan Tango reviews an implementation plan through a separate CLI. The host applies accepted changes to the selected Markdown and keeps the review ledger under `PLAN_TANGO_HOME` (default `~/.plan-tango`).

## Install

Node.js 18 or newer is required. Install the CLI binaries separately.

```sh
node scripts/install.mjs --hosts codex,opencode,agy --reviewers codex,opencode,agy
node scripts/install.mjs --check
```

Use `--hosts none --reviewers agy` for an installation without host commands. OpenCode gets `/plan-tango`, Codex uses `$plan-tango`, and Antigravity discovers the shared skill in supported setups. Use `--force` to update managed files.

## Readiness

The OpenCode and Antigravity reviewer adapters require per-host, per-platform qualification before they accept a plan. Inspect availability using `node <core>/scripts/doctor.mjs --host agy --reviewer codex --json`. Binary and configuration checks do not test model responses or quota. The OpenCode reviewer starts one private loopback server per attempt and proves its readiness in the checkout before the plan leaves the process, so an environment that blocks loopback is reported before the plan is sent.

Choose different host and reviewer CLI. OpenCode routes use `provider/model[#variant]`. Kimi is retired in the npm workflow. A saved Kimi run remains available for inspection. The previous Claude marketplace interface is outside this distribution.

The release acceptance matrix covers the six directions between different host and reviewer CLIs.
