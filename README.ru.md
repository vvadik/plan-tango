# Plan Tango

Plan Tango отправляет план на ревью через отдельный CLI. Текущий хост применяет согласованные изменения к выбранному Markdown. Журнал и состояние находятся в `PLAN_TANGO_HOME` (по умолчанию `~/.plan-tango`).

## Установка

Нужен Node.js 18 или новее. Бинарники CLI устанавливаются отдельно.

```sh
node scripts/install.mjs --hosts codex,opencode,agy --reviewers codex,opencode,agy
node scripts/install.mjs --check
```

Режим `--hosts none --reviewers agy` устанавливает ядро и профиль ревьюера без хост-команд. OpenCode использует `/plan-tango`, Codex — `$plan-tango`. Antigravity подхватывает общий skill в проверенных конфигурациях. Для обновления управляемых файлов используйте `--force`.

## Готовность

Для отправки плана в OpenCode или Antigravity требуется проверка конкретной пары и платформы. Состояние бинарников и настроек проверяет `node <core>/scripts/doctor.mjs --host agy --reviewer codex --json`. Ответы модели и квоты этим вызовом не проверяются.

Ревьюер и хост выбираются из разных CLI. Маршрут OpenCode имеет формат `provider/model[#variant]`. Kimi выведен из npm-цикла, старые записи доступны для просмотра. Интеграция Claude Marketplace отложена.

Матрица приёмки охватывает шесть направлений между разными хостами и ревьюерами.
