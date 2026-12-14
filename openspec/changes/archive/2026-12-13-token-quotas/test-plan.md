# Test Plan: `token-quotas` (`megabrain-core`)

## Уровни тестов

| Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|
| Unit (`@megabrain/contracts`) | Валидация схем `QuotaTokenBudget`, `QuotaExceededDetail`, `ReportUsageRequest/Response`, `UserQuotaSnapshot`, совместимость `CapabilityTokenClaims` с и без `quota`, `ErrorMessage` с `quota_exceeded` и `StreamEvent` `quota.exceeded` | Vitest (`packages/contracts/`) | Каждый коммит (`pnpm test`) |
| Unit (`@megabrain/auth`, `@megabrain/activities`) | Разбор `429 quota_exceeded` с `QuotaExceededDetail` и `reportUsage` в `CortexClient`, извлечение `cachedInputTokens` в `AiSdkModelPort`, `reportRunUsage` activity и fail-open в локальный бюджет, списание VLM в `page-review`, `image-analyze`, `doc-visual-qa`, проброс `quota_exceeded` в `page-create` | Vitest (`packages/auth/`, `packages/activities/`) | Каждый коммит (`pnpm test`) |
| Unit (`@megabrain/workflows`, `@megabrain/gateway`, `@megabrain/cortex-stub`) | Жёсткий стоп в `agentWorkflow` (`harness` и `farm`) по ответу `exhausted: true`, по `429 quota_exceeded` и по локальному `remainingUnits` при недоступности Cortex, воспроизведение сохранённых историй Temporal (`replay.test.ts`), проброс `quota_exceeded` через шлюз, учёт и идемпотентность в `cortex-stub` | Vitest (`packages/workflows/`, `packages/gateway/`, `packages/cortex-stub/`) | Каждый коммит (`pnpm test`) |
| Integration (`@megabrain/worker`) | Сквозной запуск агента и дочернего `page-builder` против `cortex-stub` с исчерпанием квоты и автоматической разблокировкой после `resetsAt` | Vitest (`--project integration`) | Перед PR / релизом |
| Сквозной на стенде | Реальные `megabrain-cortex` + `megabrain-core` + `megabrain-client`: взвешенный учёт кэшированных токенов, бюджет отдела, жёсткий стоп и восстановление | Стенд `infra/stand` + `dev-stack.sh` | При приёмке |

## Исполнители

- Автотесты всех уровней (Vitest unit и integration) разрабатывает и запускает разработчик изменения; названия тестов соответствуют названиям сценариев в спеке.
- Сквозную проверку на стенде выполняет разработчик; приёмку подтверждает владелец продукта.

## Матрица трассировки

### quota-enforcement

| Требование | Сценариев | Уровень | Задачи |
|---|---:|---|---|
| Аддитивные контракты квот в Cortex API и протоколе megabrain.v1 | 2 | Unit (`@megabrain/contracts`) | 1.1 |
| Извлечение cachedInputTokens и учёт расхода LLM и VLM | 3 | Unit (`@megabrain/auth`, `@megabrain/activities`) | 1.2, 2.1, 2.2 |
| Жёсткий стоп при исчерпании квоты в workflow и шлюзе | 4 | Unit (`@megabrain/workflows`, `@megabrain/gateway`), Integration | 2.3, 3.1, 3.2 |
| Поддержка квот в cortex-stub и детерминизм Temporal | 2 | Unit (`@megabrain/workflows`, `@megabrain/cortex-stub`), Integration | 1.2, 2.3, 3.2 |

## Ручные проверки

| Сценарий | Почему не автотест | Как проверяется |
|---|---|---|
| Реальное извлечение `cachedInputTokens` на живых провайдерах (DeepSeek Flash / Armada Qwen) на длинном многошаговом треде | Зависит от фактического формата ответа внешнего провайдера и наличия prompt caching на его стороне | Контрольный прогон 3-шагового треда на стенде с проверкой записи `cached_input_tokens` и `weighted_units` в `quota_usage_entry` |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Жёсткий стоп в личном чате и Space-треде при исчерпании квоты | `megabrain-cortex`, `megabrain-core`, `megabrain-client` | После шага, доведшего остаток до 0, `agentWorkflow` немедленно останавливается и публикует `quota.exceeded` с `scope`, `window`, `resetsAt`; последующий `user.message` до `resetsAt` отклоняется шлюзом с `error { code: "quota_exceeded", quota }` без вызова модели |
| Списание дочернего `page-builder` и VLM в квоту инициатора | `megabrain-cortex`, `megabrain-core` | Расход `page-builder` и `page.review` списывается по `userId` инициатора; при исчерпании бюджета отдела `page.create@1` завершается без публикации HTML и передаёт причину с названием отдела и `resetsAt` |

## Критерии приёмки

- Все 11 сценариев по 4 требованиям спеки `quota-enforcement` покрыты автотестами (100% матрицы трассировки) и проходят без пропусков.
- Тест воспроизведения историй Temporal `packages/workflows/src/replay.test.ts` проходит на 100%.
- Команды `pnpm build && pnpm lint && pnpm test` и `openspec validate token-quotas --strict` завершаются с кодом `0`.
- Обновлены контрактные документы `docs/contracts/cortex.md` и `docs/protocol.md`.

## Данные и стенды

- Фикстуры `cortex-stub` с настроенными квотами пользователя, отдела и тенанта и тестом `429 quota_exceeded`.
- Мок-ответы AI SDK с полем `inputTokenDetails.cacheReadTokens` (и без него — проверка fallback в `0`).
- Локальный стенд `infra/stand` + `dev-stack.sh` с реальным `megabrain-cortex`.
