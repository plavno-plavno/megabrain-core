# Пилот 2.4: переход закреплённого workflow на новую версию при Continue-As-New

**Дата:** 2026-12-07. **Стенд:** Temporal 1.32.2 (Postgres, Advanced Visibility), TypeScript SDK 1.27.0.

## Что проверяли

Схему из design, решение 13: workflow закреплён за версией (`PINNED`), при новой текущей версии он узнаёт об этом из `workflowInfo().targetWorkerDeploymentVersionChanged` и продолжает через `makeContinueAsNewFunc({ initialVersioningBehavior: "AUTO_UPGRADE" })`. Механизм в Temporal — в предварительной версии.

## Как

Интеграционный тест `packages/worker/src/rollout.int.test.ts` с проверочным workflow `versionProbeWorkflow` (`packages/workflows/src/workflows/version-probe.ts`): два воркера одного развёртывания с Build ID `v1` и `v2`, workflow с ожидающим элементом, смена текущей версии, пакетный сигнал-«будильник».

## Результат

**Положительный.** Переход на `AUTO_UPGRADE` с патчами не нужен.

| Проверка | Результат |
|---|---|
| Workflow стартует на текущей версии `v1` | да |
| После смены текущей версии на `v2` спящий workflow остаётся на `v1` | да |
| После будильника признак `targetWorkerDeploymentVersionChanged` выставлен, workflow делает Continue-As-New | да |
| Следующий отрезок исполняется на `v2` | да |
| Ожидающий элемент (аналог нерешённого согласования) перенесён | да |
| На `v1` не осталось идущих workflow | да, через 1–2 секунды |

## Найденные особенности

- `toCanonicalString` из `@temporalio/common` 1.27 даёт строку версии через точку (`развёртывание.build`), а сервер хранит поисковый атрибут `TemporalWorkerDeploymentVersion` через двоеточие (`развёртывание:build`). Запрос видимости строится вручную (`runningOnVersionQuery`).
- `defaultVersioningBehavior` обязателен при `useWorkerVersioning: true`; пример воркера в документации Temporal его пропускает.
- Признак новой версии появляется только после исполнения шага workflow — спящий workflow без будильника его не увидит. Будильник обязателен в процедуре вывода версии (`docs/runbook/deploy.md`).

## Не проверено

- Перенос настоящего ожидающего согласования через Update — появится с `AgentWorkflow` (задачи 7.3, 7.5, 7.5a); здесь использован аналог на сигналах.
- Поведение при тысячах спящих workflow — нагрузочная проверка 14.3.
