# Test Plan: Контекст и векторный поиск — Этап 1 (`megabrain-core`)

## Уровни тестов

| Уровень | Что проверяет | Инструменты и стенд | Когда запускается |
|---|---|---|---|
| **Модульные тесты (unit)** | Zod-контракты (`contracts`), `block-extract.ts` (PDF постранично, DOCX/MD/HTML/код), чанкер с Contextual Chunk Headers, расчёт `EffectiveContextPlan` и RRF, `embedding-client.ts`, `planApproval` (`untrustedContextReadInTurn`), сборку `citations[]`, `InMemoryContextStore`. | Vitest (`pnpm test`), без внешней БД. | Каждый коммит, CI. |
| **Интеграционные тесты PG + `pgvector`** | Реальные миграции `core/` и `context/` в **обоих режимах** (1 БД и 2 раздельные БД + read-реплика), `FORCE RLS`, `halfvec` (1024/1536/3072 dim), `hnsw.iterative_scan`, blue/green переключение `embed_generation`, `space_outbox` + fast-path delete, graceful degradation при падении `MB_CONTEXT_DB`. | Vitest `*.int.test.ts` + PG 17 (`pgvector/pgvector:pg17`) + второй PG 17 без `pgvector` (профиль `context-db`). | CI, перед релизом. |
| **Workflow & Replay тесты Temporal** | `ingestSourceWorkflow` (дедупликация `sha256`, статусы `queued→indexing→ready`/`failed`), `reindexContextWorkflow`, `agentWorkflow` (ambient retrieval в user-turn, неизменный `systemPrompt`, `citations[]`, `untrustedContextReadInTurn`, replay истории до патча `context-ambient-v1`). | Vitest + `@temporalio/testing` (`TestWorkflowEnvironment`) + stub Space/Embedding. | CI, перед релизом. |

## Исполнители

- Разработка и прогон всех уровней тестов — команда/агент реализации change `space-context-stage-1`.
- Финальная приёмка — владелец продукта после зелёного CI и стендовой проверки.

## Матрица трассировки

### context-storage

| Требование | Сценариев | Уровень | Задачи |
|---|---:|---|---|
| Изолированная схема `mb_context` и двойная топология БД | 3 | unit, integration (PG 1-DB и 2-DB) | 2.1, 2.2, 2.5 |
| Динамическая размерность `halfvec` и Blue/Green смена поколения (`embed_generation`) | 3 | integration (PG + `pgvector`) | 2.2, 2.3, 2.5 |
| Консистентность Space DB и Context DB (Outbox + Fast-path Delete + Сверка) | 2 | unit, integration (PG) | 2.4, 2.5 |
| Отказоустойчивая деградация (Graceful Degradation) | 2 | unit, integration (PG) | 2.3, 2.5 |

### context-ingestion

| Требование | Сценариев | Уровень | Задачи |
|---|---:|---|---|
| Структурное извлечение документов и сохранение `.derived/{path}.blocks.json` | 2 | unit, integration | 3.1, 3.5 |
| Нарезка чанков с Contextual Chunk Headers и `parent_id` | 1 | unit | 3.1 |
| Индексация файла треда в контекст всего Space с бустом родного треда | 1 | unit, integration | 3.2, 3.5 |
| Реактивный `ingestSourceWorkflow` и blue/green `reindexContextWorkflow` | 3 | unit, Temporal workflow | 3.3, 3.4, 3.5 |
| Metadata-only события `mb.space.events` | 1 | unit | 1.2, 3.4 |

### context-retrieval

| Требование | Сценариев | Уровень | Задачи |
|---|---:|---|---|
| Серверный расчёт `EffectiveContextPlan` и строгая изоляция личного контекста | 3 | unit, integration | 4.1, 4.5 |
| Гибридный RRF-поиск с весами уровней и расширением соседних чанков | 1 | unit, integration (PG + `pgvector`) | 4.1, 4.5 |
| Платформенные инструменты `context.search@1`, `context.read@1`, `context.list@1` | 2 | unit, integration | 4.2, 4.5 |
| Cache-safe Ambient Retrieval и структурные цитаты (`citations[]`) | 2 | unit, Temporal workflow + replay | 4.3, 4.5 |
| Защита от prompt injection через taint-флаг `untrustedContextReadInTurn` | 2 | unit, Temporal workflow | 4.4, 4.5 |

## Ручные проверки

| Сценарий | Почему не автотест | Как проверяется |
|---|---|---|
| Живая миграция данных из 1 БД в 2 БД через `pg_dump --schema=mb_context` на стенде | Операционная процедура devops с перезапуском контейнеров | На стенде `infra/stand/` проиндексировать файлы в 1 БД, выгрузить `mb_context` в контейнер `context-db`, выставить `MB_CONTEXT_DB`, перезапустить `@megabrain/space` и проверить поиск и цитаты. |

## Сквозные сценарии

| Сценарий | Приложения | Наблюдаемый результат |
|---|---|---|
| Загрузка PDF в тред Space и ответ агента с постраничной цитатой | `megabrain-cortex`, `megabrain-core`, `megabrain-client` | Файл индексируется через `ingestSourceWorkflow` (`status = ready`), агент в любом треде Space отвечает с `[1]` и `citations[0].anchor.page`, а при попытке вызвать `external`-инструмент срабатывает согласование `untrusted_context`. |
| Проверка изоляции личного файла от общего Space | `megabrain-core`, `megabrain-client` | Личный файл из `personal:{user}` не появляется в ответах и выдаче `context.search` в общем треде Space. |

## Критерии приёмки

- Все 28 сценариев из 3 спецификаций покрыты проходящими тестами (0 падений, 0 пропусков в unit, PG-интеграции и Temporal replay).
- Интеграционные тесты `context-storage` проходят и в режиме 1 БД, и в режиме раздельных БД (где основная БД работает **без** расширения `pgvector`).
- Replay-тест `agentWorkflow` подтверждает отсутствие `NondeterminismError` на историях до `space-context-stage-1`.
- В `mb.space.events` и `mb.agent.events` отсутствуют тексты документов и чанков (проверено `.strict()` Zod-схемами).
- `pnpm build`, `pnpm lint` и `pnpm test` проходят во всех пакетах монорепо.

## Данные и стенды

- `infra/stand/compose.yaml` (`pgvector/pgvector:pg17` + профиль `context-db`, SeaweedFS, Temporal, Redpanda, Redis, OpenBao).
- Тестовые фикстуры: многостраничный PDF (3+ стр., кириллица+латиница), DOCX с заголовками, Markdown, TS-код, детерминированный HTTP-стаб OpenAI `/v1/embeddings`.
