# Test Plan
## Уровни тестов
Unit tests for tools and gateway. Temporal integration for scheduling.
## Исполнители
Core developers run Vitest and TypeScript checks.
## Матрица трассировки
### dialog-execution
Switch, overlap, return, unauthorized read, filtering, notification.
### page-builder-recovery
Missing path, malformed read, repeated errors, saved draft.
## Ручные проверки
Verify deployed version and worker readiness without posting to a user chat.
## Сквозные сценарии
Hold the first response, answer in a second conversation and return to the first.
## Критерии приёмки
No mixed responses or duplicate automatic generation.
## Данные и стенды
Use synthetic messages and a temporary Temporal test environment.
