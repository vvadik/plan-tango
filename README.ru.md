# plan-tango

[English](README.md) · версия 0.8.0 · MIT

plan-tango гоняет implementation plan через внешнее AI-ревью: reviewer находит дефекты → текущий CLI правит **только план** → reviewer проверяет заново. Цикл заканчивается на чистом `ALLOW`, polish-only замечаниях или одном из детерминированных стоп-критериев.

## Поддерживаемые комбинации

| Текущий CLI (host/fixer) | Reviewer | Вызов |
|---|---|---|
| Kimi Code | Codex (default) или Kimi | `/skill:plan-tango` |
| Codex | Kimi (default) или Codex | `$plan-tango` |
| Claude Code | Codex (default) или Kimi | `/plan-tango:tango` |

Если `--reviewer` не передан, интерактивный host спрашивает, кому отдать ревью. Для `--resume` reviewer остаётся тем же, что в сохранённом state.

## Установка

Нужны Node.js 18+ с `npx` и установленные/авторизованные reviewer CLI (`codex`, `kimi`). Локальный clone репозитория не нужен.

Установка release напрямую из GitHub:

```bash
npx --yes github:vvadik/plan-tango#v0.8.0
```

Для установки нового release замени тег и добавь `--force`:

```bash
npx --yes github:vvadik/plan-tango#v0.8.0 --force
```

Installer создаёт self-contained skills в `~/.agents/skills/plan-tango` и `~/.agents/skills/plan-tango-settings`. Обновление заменяет только эти skill directories; настройки `~/.plan-tango` и plan state не затрагиваются. После обновления перезапусти Kimi/Codex, чтобы CLI подхватили новые файлы skills.

Из source checkout по-прежнему доступен `node scripts/install.mjs [--force] [--check]`.

Для Claude Code marketplace-структура сохранена:

```text
/plugin marketplace add vvadik/plan-tango
/plugin install plan-tango@plan-tango
/reload-plugins
```

## Использование

```text
/skill:plan-tango <plan-path> --reviewer codex       # Kimi → Codex
$plan-tango <plan-path> --reviewer kimi              # Codex → Kimi
/plan-tango:tango <slug-or-path> --reviewer codex    # Claude → Codex
```

Без пути используется активный plan текущего host, затем newest plan только в его настроенных plan dirs. Если Codex держит proposed plan только в контексте, host adapter сначала сохраняет точный Markdown в `~/.plan-tango/plans/<slug>.md`; при запрете записи нужен explicit path или разрешение.

Для Codex → Kimi внутри Codex sandbox host должен разрешить запись session storage Kimi (`~/.kimi-code` по умолчанию) как additional directory и включить сеть. Это инфраструктурный доступ CLI; у reviewer agent по-прежнему нет write/shell tools.

Основные опции:

- `--reviewer codex|kimi` — пропустить интерактивный выбор;
- `--max-iter 1..12` — лимит итераций (default 6);
- `--continue-thread` / `--fresh-each` — переиспользовать reviewer session или начинать независимый audit;
- `--lenient` — остановиться при отсутствии critical/major;
- `--quiet`, `--verbose-report` — уровень вывода;
- `--resume`, `--takeover` — продолжить state / перехватить stale или corrupt lock после проверки;
- `--model <alias>` — модель выбранного reviewer;
- Codex-only: `--effort`, `--service-tier`, `--fast`, `--codex-profile`;
- Claude-only: `--final-check` — opt-in Opus sanity-check после сходимости.

## Настройки

`PLAN_TANGO_HOME` меняет корень настроек; default `~/.plan-tango`:

```text
config.json                 # общие настройки цикла
hosts/kimi.json             # default_reviewer, plan_dirs, host defaults, reviewer overrides
hosts/codex.json
hosts/claude.json
reviewers/codex.json        # model, effort, profile, thread mode
reviewers/kimi.json         # model, thread mode
```

Precedence: **CLI > host reviewer override > host > reviewer > shared > built-in default**.

Пример `hosts/codex.json`:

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

Настройки через `/skill:plan-tango-settings` в Kimi или `$plan-tango-settings` в Codex. Запись атомарная, с backup и повторной валидацией. Для Claude старый `~/.claude/plan-tango/config.json` работает как fallback, пока нет нового shared config.

## Core logic

Сохранены и вынесены в `plugins/plan-tango/core/`:

- одинаковый verdict contract `ALLOW/BLOCK` и severity-ranked findings;
- continue/fresh sessions и reset-prompt против anchor bias;
- snapshots перед правками и SHA-256 integrity check;
- lease-lock на конкретный plan, resume и атомарный idempotent commit;
- stable finding hashes для stuck/oscillation detection;
- severity-aware stop: minor/nit не заставляют бесконечно полировать план;
- regression detection и hard cap 12.

State, ledger, lock, snapshots и workspace создаются рядом с выбранным `.md` планом, независимо от CLI.

## Безопасность

- Codex reviewer всегда запускается с `--sandbox read-only`; config не может изменить sandbox/approval policy.
- Kimi reviewer запускается с отдельным agent profile, где доступны только `Read`, `Grep`, `Glob`; Bash, Edit, Write и delegation отсутствуют.
- Только текущий host применяет правки и только к plan file. Упоминание source file в finding не даёт разрешения его редактировать.
- Lock release выполняется на terminal paths; чужой lock не удаляется при session mismatch.

## Разработка и диагностика

```bash
node plugins/plan-tango/core/scripts/doctor.mjs --json
node plugins/plan-tango/core/scripts/run-review.mjs --probe-all
```

`doctor` не вызывает модели: он проверяет CLI probes, config precedence, parsers, stop conditions, arbitrary paths, lock/workspace/snapshot и idempotent commit на временных файлах.

Структура: `plugins/plan-tango/core/reviewers/` — адаптеры запуска, `plugins/plan-tango/core/hosts/` — host UX/редактирование, `plugins/plan-tango/core/references/workflow.md` — общий цикл, `skills/` — Kimi/Codex entrypoints, `plugins/plan-tango/` — Claude adapter. Новый reviewer добавляется модулем в реестре без изменения stop/resume логики.

История: [CHANGELOG.ru.md](CHANGELOG.ru.md).
