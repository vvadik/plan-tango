# plan-tango для Claude Code

[Общая документация](../../README.ru.md) · [English](../../README.md)

Claude Code остаётся поддерживаемым host. Текущая Claude-сессия правит активный план, а Codex или Kimi работает как внешний read-only reviewer.

## Установка и запуск

```text
/plugin marketplace add vvadik/plan-tango
/plugin install plan-tango@plan-tango
/reload-plugins
/plan-tango:tango [slug-or-path] [--reviewer codex|kimi]
```

Сначала используется активный Claude plan path, затем explicit path/slug и newest plan в `~/.claude/plans`. Runtime-артефакты лежат рядом с планом. Старый `~/.claude/plan-tango/config.json` читается как legacy fallback.

В Claude сохранён optional `--final-check`: после сходимости read-only Opus subagent делает один sanity-check. При critical/major разрешена одна plan-only корректировка и один повторный внешний review. Проверка выключена по умолчанию и не предлагается для Kimi/Codex host в этом релизе.

Выбор reviewer, слоистые настройки, безопасность, resume и диагностика описаны в корневой документации. Общая реализация находится в `core/`; scripts внутри plugin — compatibility entrypoints.
