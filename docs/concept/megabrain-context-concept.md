# Megabrain Context — концепт единой системы контекста и знаний

**Что это:** концепт именованных вложенных контекстов, мультимодальной индексации и векторно-гибридного поиска для платформы Megabrain (эволюция разделов «Коллекции» и «Записи» из `megabrain2-concept.md` §11.3–11.4 и `megabrain-spaces-concept.md` §4.2).
**Статус:** согласованный концепт v1.0 (2026-12-12; зафиксированы все архитектурные решения: Postgres-first на `pgvector` + опциональная отдельная Context DB, `llm.embedding_model` в Cortex `/settings/llm`, 4-уровневая иерархия с адаптивным показом Департамента, файл треда сразу в контексте Space, гибрид DuckDB + PG Datasets для таблиц; аудио/ASR помечено как отложенное расширение).
**Связанные документы:** `megabrain-core/docs/concept/megabrain2-concept.md` (§11.1–11.10), `megabrain-spaces-concept.md`, `megabrain-cortex-concept.md`, `megabrain-observability-concept.md`, `AGENTS.md`.
*Фрагменты кода и SQL ниже — иллюстративный псевдокод для фиксации модели и контрактов.*

---

## 1. Проблема, цель и зафиксированные принципы

Сотрудник в Megabrain работает с десятками разнородных материалов: договоры PDF/DOCX, скриншоты и сканы, Excel-прайсы, корпоративные БД/ERP, переписка в тредах (а в перспективе — и аудиозаписи созвонов, отложенный этап).

**Цель:** сделать так, чтобы всё это автоматически складывалось в **живой контекст** работы, который:
1. **Незаметен для обычного сотрудника** — человек просто кидает файл, картинку или таблицу в чат/Space и задаёт вопрос. Агент сам находит нужное и отвечает со ссылками на точное место (страница, область скана, лист таблицы). Никаких терминов «вектор», «чанк», «RAG» в интерфейсе.
2. **Устроен как вложенные уровни видимости:** `Чат / Тред -> Space -> Департамент -> Компания` (и отдельно `Личный`).
3. **Организуется в именованные контексты** (например, «Тендер Ромашка», «Регламенты закупок 2026»), которыми можно **поделиться в другой чат или Space** — живой ссылкой или замороженным снимком.
4. **Живёт на Postgres (`pgvector`), без лишней векторной БД:** по умолчанию всё работает в **одной базе данных** с минимальным порогом развёртывания, но архитектура с первого дня допускает **вынесение хранилища контекстов в отдельный сервер PostgreSQL** (опционально + read-реплика), чтобы векторная нагрузка не влияла на основную OLTP-базу.
5. **Соблюдает инварианты Megabrain:** двухконтурную приватность (Cortex = права и метаданные, Core = контент и векторы), on-prem периметр без интернета, `FORCE RLS`, `Intersection Law` и 60%-сплит превью в клиенте.

---

## 2. Сквозной сценарий (Anchor Scenario: «Тендер Ромашка»)

Чтобы проверить, как концепт работает глазами обычного сотрудника, который не знает слова «вектор»:

1. **Накопление (Уровень 0 — без настроек):**
   Менеджер Елена в Space **«Q4 Launch: Ромашка»** (тред `#pricing`) перетаскивает в чат `romashka-brief.pdf`, скан допсоглашения `addendum-scan.png` и прайс `price-q4.xlsx`. Файлы загружаются в S3, а в фоне `IngestWorkflow` разбирает PDF по страницам, распознаёт скан через VLM/OCR, снимает схему с Excel и индексирует всё в контекст **Space** (с пометкой родного треда `#pricing` для повышенного приоритета). Елена ничего не нажимает.
2. **Ответ с цитатами из разных уровней:**
   Елена пишет: `@analyst проверь, укладываемся ли мы в регламент по скидке из допсоглашения и какая маржа по прайсу и остаткам ERP`.
   - Агент автоматически получает быстрый ambient-контекст и довызывает `context.search`, `context.query` (DuckDB по `price-q4.xlsx`) и MCP-инструмент `erp_sql` (найдя нужную таблицу в каталоге БД, подключённой к Space).
   - Ответ приходит с кликабельными ссылками: `[1] addendum-scan.png` (контекст Space / тред `#pricing`), `[2] Регламент закупок, стр. 4 (Verified)` (контекст Компании), `[3] price-q4.xlsx · Лист Q4, строка 14` (контекст Space).
   - Елена кликает `[2]` — справа открывается 60%-панель ровно на странице 4 регламента с подсвеченным пунктом.
3. **Именованный контекст и шаринг в другой чат (Уровень 1):**
   В конце обсуждения агент предлагает (или Елена нажимает сама): **«Сохранить эти материалы как контекст "Тендер Ромашка"»**. Затем Елена нажимает **«Поделиться → Space "Юристы" / #contract-review (Снимок)»**.
   - В треде юристов над полем ввода появляется чип `[Тендер Ромашка · снимок от 12.12]`.
   - Юрист спрашивает своего агента про риски оплаты — агент цитирует те же PDF, скан и Excel с 60%-превью, но **не получает права** делать живые SQL-запросы в ERP аналитика.
   - Когда сделка закрыта, Елена отзывает шаринг одним кликом — у юристов доступ закрывается мгновенно.

---

## 3. Опора на реальную кодовую базу (что уже есть и что закрываем)

| Слой | Что уже работает в коде | Пробелы, которые закрывает концепт |
|---|---|---|
| **Хранение и поиск** (`megabrain-core/packages/space`) | PG `17.12-alpine`, `FORCE RLS`, SeaweedFS `4.56` (версионированный S3), `PostgresWorkspaceSearchStore` (уже принимает `urlOrPool: string \| pg.Pool`), FTS+trigram `search_documents` (`004_workspace_search.sql`), экстрактор PDF/DOCX/XLSX/HTML (`text-extract.ts`). | Нет `pgvector` в `compose.yaml`; нет таблицы чанков (1 строка = 1 документ); `image/*`, `audio/*`, `video/*` пропускаются; нет раздельной схемы/БД под контексты; нет `IngestWorkflow`, очереди `tools-embed` и `mb.space.events`. |
| **Инструменты и рантайм** (`packages/activities`, `workflows`) | `space.read@1`, `space.delete@1`, `space.save_artifact@1`, `image.analyze` (VLM `armada`/`qwen3.8-vl`), платформенные `doc.{create,read,edit}@1` (`autoAttach='client-facing'`), парсер CSV/XLSX внутри `page-tools.ts`. | **`space.search` не реализован** (только заглушка в `summarizeToolCall`); у агентов нет поиска по Space даже по FTS; `image.analyze` не кэширует результат в `.derived/`; в `SpaceThreadWorkflow` гранты даются только на вложения *последнего* сообщения; нет taint-флага `spaceReadInTurn`. |
| **Контрольная плоскость** (`megabrain-cortex`) | Single-tenant (`CORTEX_TENANT`), дерево `Department.ancestors[]` + `effective_user_role`, Spaces + ростер, `googleapis/mcp-toolbox` (13 SQL-движков, `{id}_tables`/`{id}_sql`), `CapabilityTokenClaims` (`space_access`, `tools_hash`), `LlmConnection` + `SystemSetting` (`llm.harness_model`, `llm.harness_engines`) + OpenBao, `outbox_event` → `mb.cortex.events`, аудит. | Нет параметра `llm.embedding_model` (и опциональных слотов `stt`/`rerank`/`vision`) в `/settings/llm`; нет сущностей и ролей курации контекстов; `GrantResource` ограничен `files:(inbox\|docs\|artifacts)/`; нет data-policy/классификации в `TenantPolicy`. |
| **Десктоп-клиент** (`megabrain-client`) | Правая 60% сплит-панель `FilePreviewPane` (CodeMirror 6, TipTap DOCX, изолированный HTML `WebContentsView`), `Cmd+K` Workspace Search + `HistoricalContextView`, Drag&Drop/clipboard загрузка, `Ctrl`-переключатель агентов и `@mentions`, 9 языков + RTL. | Нет `<ContextBar>` над композером, вкладки «Контексты» в Space и цитатных чипов в `markdown.tsx`; PDF склеивает страницы (`mergePages: true`); нет аудио-превью (CSP `media-src 'self'` блокирует `blob:`/`data:`); нет структурных якорей в `FilePreviewPane`. |

---

## 4. Архитектурный принцип: два контура

Граница из `megabrain-cortex-concept.md` (§2) и `workspace-search` сохраняется без исключений:

```
+-------------------------------------+       +------------------------------------------+
|  CORTEX (Control Plane)             |       |  MEGABRAIN-CORE (Execution Plane)        |
|  "Кто, что и в каких пределах"      |       |  "Контент, индексы, поиск, агенты"       |
+-------------------------------------+       +------------------------------------------+
| - Метаданные контекстов Компании и  |       | - SeaweedFS (S3): оригиналы и .derived/  |
|   Департаментов, кураторы, RBAC     |       | - Space DB (PG 17, основная OLTP):       |
| - Department.ancestors[]            |       |   spaces, files, grants, thread_*,       |
| - Настройки LLM: `llm.embedding_    | ----> |   search_documents, space_outbox         |
|   model` (пресеты + локальный URL)  | JWT + | - Context DB (схема mb_context):         |
|   + Vault `secretRef` (без ключей)  | /int  |   по умолчанию В ТОЙ ЖЕ PG 17, опциональ-|
| - TenantPolicy (правила данных,     |       |   но — на отдельном сервере PG 17!       |
| - Реестр БД (mcp-toolbox) и MCP     | <---- | - Temporal: IngestWorkflow, AgentWorkflow|
| - Аудит и Tier-1 расход (метаданные)| meta  | - Инструменты context.*@1 + ambient RAG  |
|                                     |       | - Redpanda: mb.space.events (без текста) |
+-------------------------------------+       +------------------------------------------+
```

**Запрет:** тексты документов, транскрипты, чанки, эмбеддинги и ответы поиска **никогда** не попадают в Cortex и в `mb.agent.events` / `mb.space.events`.

---

## 5. Топология БД: одна база по умолчанию, отдельная БД как опция

Векторные индексы HNSW, фоновая пакетная запись чанков и `VACUUM` по векторам создают профиль нагрузки (RAM под граф HNSW, CPU, WAL/IO), отличный от OLTP-нагрузки чатов, прав и Temporal. При этом для малых и средних установок (и локального стенда) разворачивать второй сервер PostgreSQL избыточно.

Поэтому **весь контур контекстов изолируется на уровне Postgres-схемы `mb_context` и отдельного клиента `ContextDb`** — по тому же паттерну `urlOrPool`, который уже есть в `PostgresWorkspaceSearchStore` (`packages/space/src/workspace-search.ts:97`).

### 5.1 Три поддерживаемые топологии (один и тот же код!)

```
  РЕЖИМ 1 (ПО УМОЛЧАНИЮ): ОДНА БД               РЕЖИМ 2 (ОПЦИЯ): ВЫДЕЛЕННАЯ CONTEXT DB
  MB_CONTEXT_DB не задан                        MB_CONTEXT_DB=postgres://ctx-pg:5432/mb_context
  +--------------------------------------+      +---------------------+     +----------------------+
  |  Primary PostgreSQL 17 (+pgvector)   |      |  Primary PG 17      |     |  Context PG 17       |
  |  +----------------+---------------+  |      |  (чистый OLTP,      |     |  (pgvector 0.8+,     |
  |  | schema: public | schema:       |  |      |   БЕЗ pgvector!)    |     |   опц. pgvectorscale |
  |  | spaces, files, | mb_context    |  |      |                     |     |   и pg_search;       |
  |  | grants,        | contexts,     |  |      |  schema: public     |     |   много RAM + NVMe)  |
  |  | thread_*,      | shares,       |  |      |  spaces, files,     |     |                      |
  |  | space_outbox   | chunks (HNSW),|  |      |  grants, thread_*,  |     |  schema: mb_context  |
  |  |                | datasets      |  |      |  space_outbox       |     |  contexts, shares,   |
  |  +----------------+---------------+  |      +----------+----------+     |  chunks, datasets    |
  |    ^                ^                |                 |                +----------+-----------+
  |    | SpaceDb pool   | ContextDb pool |                 | space_outbox              ^
  |    | (max: 10)      | (max: 10,      |                 +--(Redpanda mb.space.events)
  |    |                |  timeout: 5s)  |                 +--(fast-path delete <10ms)
  +--------------------------------------+

  РЕЖИМ 3 (ВЫСОКАЯ НАГРУЗКА): CONTEXT DB + READ REPLICA
  MB_CONTEXT_DB=... (запись: IngestWorkflow, save/share)
  MB_CONTEXT_DB_READ_URL=... (чтение: context.search, ambient retrieval -> не мешают друг другу!)
```

### 5.2 Пять инженерных правил, делающих переключение бесшовным

1. **Инвариант с первого дня — ноль cross-schema / cross-DB `FOREIGN KEY`.**
   Таблицы в `mb_context` **никогда** не объявляют SQL `REFERENCES public.files` или `public.spaces`, даже в однобазовом режиме. Связь идёт только по логическим ключам `(tenant, scope, source_kind, source_id, version_id)`. За счёт этого SQL-запросы, планы и RLS на **100% идентичны** в Режиме 1 и Режиме 2 (и оба режима гоняются в CI).
2. **Раздельные миграции и роли БД:**
   - `packages/space/src/migrations/core/` (`001`–`004` + `005_space_outbox.sql`) — накатываются на `MB_SPACE_DB` (не требуют `CREATE EXTENSION vector`!).
   - `packages/space/src/migrations/context/` (`001_context_schema.sql` — `CREATE SCHEMA mb_context`, `CREATE EXTENSION vector`, роль `megabrain_context` с `NOSUPERUSER NOBYPASSRLS`, `FORCE RLS`) — накатываются на `MB_CONTEXT_DB ?? MB_SPACE_DB`.
3. **Изоляция пулов даже в Режиме 1 (1 БД):**
   `ContextDb` всегда открывает **собственный ограниченный пул соединений** с жёстким `statement_timeout` (например, `5s` на поиск, `30s` на ингест), чтобы тяжёлый векторный запрос или переиндексация не могли забить пул `SpaceDb` (`max: 10`) и затормозить отправку сообщений в чатах.
4. **Консистентность между Space DB и Context DB (Outbox + Fast-path + Sweeper):**
   Поскольку в Режиме 2 между `Space DB` и `Context DB` нет распределённой 2PC-транзакции, используется уже проверенный в Cortex паттерн **Transactional Outbox**:
   - При записи/подтверждении/удалении файла или `purgeExpiredInbox` Space-сервис в **одной транзакции** с `files` пишет событие в `space_outbox` (`file.upserted` / `file.deleted`).
   - **Fast-path для удалений (<10 мс):** сразу после коммита Space-сервис делает синхронный best-effort вызов `ContextDb.markSourceDeleted(...)` — удалённый файл исчезает из поиска мгновенно.
   - **Гарантированная доставка:** релей `space_outbox` → Redpanda `mb.space.events` запускает `IngestWorkflow` (для новых версий) или идемпотентно чистит чанки (если fast-path не прошёл из-за сетевого сбоя).
   - **Страховочный сверщик (reconciliation):** периодическая джоба (по аналогии с `search-backfill.ts`) сверяет `files` vs `indexed_sources` и подчищает «сирот».
   - **Отзыв прав и шаринга (`context_shares`)** всегда строго ACID, потому что `context_shares` и `context_chunks` живут внутри одной `mb_context` БД.
5. **Graceful Degradation (отказоустойчивость):**
   Если выделенный сервер `MB_CONTEXT_DB` (или сервис эмбеддингов) временно недоступен, **чаты, загрузка файлов и Space продолжают работать в штатном режиме**:
   - Ambient retrieval тихо деградирует до существующего лексического `search_documents` в `MB_SPACE_DB` (или пропускается с метрикой);
   - События новых файлов копятся в `space_outbox` / Redpanda и автоматически доиндексируются, когда `Context DB` вернётся.

### 5.3 Конфигурация и переезд живой установки из 1 БД в 2 БД

```bash
# По умолчанию (Режим 1: всё в 1 БД)
MB_SPACE_DB=postgres://megabrain_space:...@primary-pg:5432/megabrain
# MB_CONTEXT_DB не задан -> автоматически используется MB_SPACE_DB (схема mb_context)

# Опционально (Режим 2/3: вынесенный сервер контекстов)
MB_CONTEXT_DB=postgres://megabrain_context:...@context-pg:5432/megabrain_context
MB_CONTEXT_DB_READ_URL=postgres://megabrain_context_ro:...@context-pg-ro:5432/megabrain_context
MB_CONTEXT_DB_POOL_MAX=16
MB_CONTEXT_SEARCH_TIMEOUT_MS=5000
```

**Как переехать с 1 БД на 2 БД по мере роста клиента (без изменения кода):**
1. Поднять выделенный PG 17 (`pgvector/pgvector:pg17`, опционально `pgvectorscale`), настроить память (`shared_buffers` 25–40% RAM, `maintenance_work_mem` 2–8 GB под HNSW, `synchronous_commit = off` для сессий ингеста, быстрый NVMe).
2. Перенести схему: `pg_dump --schema=mb_context $MB_SPACE_DB | psql $MB_CONTEXT_DB` (или перенести только метаданные `contexts/members/shares/snapshots` + прогнать `context-backfill` из версионированного SeaweedFS `.derived/`).
3. Прописать `MB_CONTEXT_DB`, перезапустить `@megabrain/space` и воркеры.
4. После проверки выполнить `DROP SCHEMA mb_context CASCADE;` на основной OLTP-базе — освободив RAM и диск.

### 5.4 Postgres-стек векторов, динамическая размерность и гибридный поиск

- **Старт (до ~2–5 млн чанков на установку):** `pgvector 0.8+` в PG 17:
  - **`halfvec` (float16) без жёсткой размерности в колонке + частичный HNSW-индекс на поколение модели (`embed_generation`):**
    Поскольку админ в Cortex `/settings/llm` может выбрать любую модель (от 768 и 1024 до 1536 и 3072 размерностей — например, `text-embedding-3-large` имеет 3072 dim!), колонка объявляется как `embedding halfvec`, а HNSW-индекс строится по выражению `(embedding::halfvec(N))` для конкретного `embed_generation`.
    - **Плюс №1:** `halfvec` занимает в 2× меньше RAM, чем float32, и поддерживает HNSW до **4000 размерностей** (обычный float32 `vector` HNSW упирается в потолок 2000 dim и падает на `text-embedding-3-large`).
    - **Плюс №2 (Blue/Green смена модели без простоя):** при смене модели в Cortex создаётся `embed_generation = N+1` и `CREATE INDEX CONCURRENTLY idx_chunks_hnsw_gen{N+1}`; пока идёт фоновая переиндексация, поиск продолжает работать по `gen{N}`, затем атомарно переключается на `gen{N+1}`, а старые чанки и индекс удаляются.
  - **`SET LOCAL hnsw.iterative_scan = relaxed_order`** — критично для Megabrain: гарантирует набор полных `top-k` результатов даже при жёсткой фильтрации по `FORCE RLS` и `scope IN (...)` / `context_id IN (...)`.
  - **Гибрид (RRF):** объединяем лексический отбор (`tsv_ru`/`tsv_en`/`tsv_simple` + `pg_trgm`) и векторный kNN через Reciprocal Rank Fusion + опциональный reranker поверх топ-25.
- **Резерв на большой масштаб (10M+ чанков, особенно удобно в Режиме 2 — на выделенной Context DB):**
  - **`pgvectorscale`** (индекс **StreamingDiskANN** на SSD + внутриграфовая фильтрация по меткам `labels` прямо по скоупам — снимает лимит RAM HNSW).
  - **`pg_search`** (ParadeDB BM25 на Tantivy внутри Postgres — апгрейд лексической половины вместо `ts_rank`).
  - Интерфейс `ContextSearchStore` изолирован от выбора индекса, поэтому смена расширения не затрагивает сервисы и контракты.

---

## 6. Иерархия контекстов: вложенные области видимости

Чтобы не путать с «контекстным окном LLM» и с правой панелью «Space Context», фиксируем термин: **Контекст знаний (Named Context, ресурс `context:{id}`)**.

```
+----------------------------------------------------------------------+
|  LEVEL 4: COMPANY   (company:{tenant})                               |
|  Канонические регламенты, прайсы, каталоги ERP/БД, корпоративная база|
|  +----------------------------------------------------------------+  |
|  |  LEVEL 3: DEPARTMENT   (dept:{departmentId})                     |  |
|  |  Наследуется вниз по Department.ancestors[] из Cortex;           |  |
|  |  в UI <ContextBar> показывается только если есть контекст отдела |  |
|  |  +----------------------------------------------------------+  |  |
|  |  |  LEVEL 2: SPACE   (shared:{spaceId})                     |  |  |
|  |  |  Все файлы Space (включая загруженные в треды!),         |  |  |
|  |  |  выжимки тредов, БД из ростера, именованные контексты    |  |  |
|  |  |  +----------------------------------------------------+  |  |  |
|  |  |  |  LEVEL 1: CHAT / THREAD  (conv:{id} / thread:{id}) |  |  |  |
|  |  |  |  История этого чата, повышенный вес файлов этого   |  |  |  |
|  |  |  |  треда, локально прикреплённые/расшаренные конт.   |  |  |  |
|  |  |  +----------------------------------------------------+  |  |  |
|  |  +----------------------------------------------------------+  |  |
|  +----------------------------------------------------------------+  |
+----------------------------------------------------------------------+

   SIDE LEVEL: PERSONAL  (personal:{userId})
   Мои файлы, мои диалоги, мои именованные контексты.
   Виден в личных диалогах; в общие Space НЕ подмешивается автоматически!
```

### Пять законов матрёшки

1. **Видимость течёт вниз.** Каждый чат автоматически «читает сквозь» свой Space, департаменты своей ветки (`Department.ancestors[]`) и контекст Компании. В UI `<ContextBar>` чип уровня **Департамент** отображается адаптивно — **только если у отдела сотрудника (или родительских отделов) реально есть опубликованный контекст**, чтобы не создавать визуального шума.
2. **Файл в треде Space сразу работает на весь Space.** Загруженный в тред Space файл индексируется в `shared:{spaceId}` с пометкой `origin_thread_id`: его находят все треды этого Space (соответствует правам `inbox/` Space), но в родном треде он получает повышенный вес при ранжировании.
3. **Публикация вверх — только явная.** Контекст Компании **не** является объединением всех Space. Документ или именованный контекст поднимается на уровень Департамента или Компании только осознанным действием куратора («Опубликовать в…»).
4. **Приоритет: ближе = важнее, кроме `Verified`.** Фрагмент из родного треда ранжируется выше остальных материалов Space, а Space — выше Департамента и Компании. Исключение: источники с флагом **`verified`** (канонический регламент компании с неистёкшим `expires_at`) побеждают устаревшие локальные копии.
5. **Личное строго изолировано от коллективного.** В общем треде Space `personal:{userId}` **никогда** не попадает в поиск автоматически — только через явное прикрепление или шаринг, чтобы ответ агента не раскрыл личные документы всему Space.

### Как сервер строит `EffectiveContextPlan` на каждом запросе

Агент никогда не передаёт «разрешённые скоупы» сам — их вычисляет `@megabrain/space` строго на основе capability-токена (`sub`, `tenant`, `space_id?`, `dept_ancestors[]`, `context_policy`):

1. **Базовый каскад:**
   - В личном чате: `[personal:{user}/conv:{convId}, personal:{user}, dept:{ancestors...}, company:{tenant}]`.
   - В треде Space: `[shared:{spaceId}/thread:{threadId}, shared:{spaceId}, dept:{ancestors...}, company:{tenant}]`.
2. **Расшаренные и прикреплённые контексты:** добавляются активные (`revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`) записи `context_shares` для текущего чата/треда/Space/пользователя/департаментов.
3. **Разворачивание вложенных контекстов:** рекурсивный `WITH RECURSIVE` по `context_members (ref_type='context')` с защитой от циклов (`max_depth = 3`).
4. **Фильтрация политикой (`TenantPolicy`):** например, если у запуска есть инструменты класса `external`, исключаются источники с меткой `sensitivity = 'confidential'`.
5. **Веса уровней:** `thread/conv (1.25)` > `attached/shared (1.15)` > `space (1.10)` > `dept (1.05)` > `company (1.00)`, плюс бонус `verified (+0.20)` и штраф за просроченный `expires_at (-0.30)`.

---

## 7. Доменная модель и схема `mb_context`

```
  Source (оригинал: файл / аудио / картинка / таблица / БД / тред)
     |
     +--[IngestWorkflow]--> Representations (.derived/: блоки, транскрипт, OCR/VLM, схема)
     |                             |
     |                             +--> context_chunks (текст + halfvec + FTS + Anchor)
     |                             +--> datasets (табличные наборы)
     |                             +--> DB Semantic Catalog (для БД в mcp-toolbox)
     v
  contexts (именованный контейнер ссылок + правила + уровень)
     |
     +--> context_members   (ссылки на file / prefix / thread / connection / dataset / context)
     +--> context_shares    (грант в другой чат / Space / пользователю / департаменту: live|snapshot)
     +--> context_snapshots (замороженный список sourceId@version для воспроизводимости)
```

**Принцип ссылок (дедупликация индекса):** источник индексируется **один раз** в своём владеющем скоупе. Именованный контекст хранит только ссылки (`context_members`) и правила — один файл может входить в 10 контекстов без копирования векторов. `Named Context` полностью заменяет и обобщает `Collection` из `megabrain2-concept.md` §11.3.

### Миграция `migrations/context/001_context_schema.sql` (иллюстративно)

```sql
CREATE EXTENSION IF NOT EXISTS vector;  -- pgvector 0.8+
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE SCHEMA IF NOT EXISTS mb_context;

-- Все таблицы ниже без FK на public.* (инвариант переносимости в отдельную БД!)
-- На всех таблицах включён FORCE ROW LEVEL SECURITY по tenant = current_setting('mb.tenant', true).

CREATE TABLE mb_context.contexts (
  tenant        text        NOT NULL,
  id            text        NOT NULL, -- ctx_...
  level         text        NOT NULL CHECK (level IN ('personal','thread','space','department','company')),
  scope_id      text        NOT NULL, -- personal:{u} | shared:{spc} | dept:{id} | company:{t}
  thread_id     text,
  name          text        NOT NULL,
  description   text        NOT NULL DEFAULT '',
  rules         jsonb       NOT NULL DEFAULT '{}',
  is_default    boolean     NOT NULL DEFAULT false,
  verified      boolean     NOT NULL DEFAULT false,
  created_by    text        NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  archived_at   timestamptz,
  PRIMARY KEY (tenant, id)
);

CREATE TABLE mb_context.context_members (
  tenant         text        NOT NULL,
  context_id     text        NOT NULL,
  ref_type       text        NOT NULL CHECK (ref_type IN ('file','prefix','thread','connection','dataset','context')),
  ref_scope      text        NOT NULL,
  ref_id         text        NOT NULL,
  pinned_version text,                -- NULL = live, иначе конкретная version_id
  label          text,
  added_by       text        NOT NULL,
  added_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, context_id, ref_type, ref_scope, ref_id)
);

CREATE TABLE mb_context.context_shares (
  tenant        text        NOT NULL,
  id            text        NOT NULL, -- csh_...
  context_id    text        NOT NULL,
  mode          text        NOT NULL CHECK (mode IN ('live','snapshot')),
  snapshot_id   text,
  target_type   text        NOT NULL CHECK (target_type IN ('conversation','thread','space','user','department')),
  target_id     text        NOT NULL,
  permissions   text[]      NOT NULL DEFAULT '{search,read}',
  can_reshare   boolean     NOT NULL DEFAULT false,
  granted_by    text        NOT NULL,
  expires_at    timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, id)
);

CREATE TABLE mb_context.context_snapshots (
  tenant        text        NOT NULL,
  id            text        NOT NULL, -- csn_...
  context_id    text        NOT NULL,
  members_json  jsonb       NOT NULL, -- [{ref_type, ref_scope, ref_id, version_id, sha256}]
  created_by    text        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, id)
);

CREATE TABLE mb_context.indexed_sources (
  tenant           text        NOT NULL,
  scope            text        NOT NULL,
  origin_thread_id text,               -- родной тред загрузки (для boost в этом треде при видимости на весь Space)
  source_kind      text        NOT NULL CHECK (source_kind IN ('file','audio','image','table','thread','connection')),
  source_id     text        NOT NULL,
  version_id    text        NOT NULL,
  sha256        text,
  status        text        NOT NULL CHECK (status IN ('queued','indexing','ready','failed','deleted')),
  error_message text,
  chunk_count   integer     NOT NULL DEFAULT 0,
  verified      boolean     NOT NULL DEFAULT false,
  sensitivity   text        NOT NULL DEFAULT 'internal', -- public | internal | confidential
  expires_at    timestamptz,
  embed_model   text,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, scope, source_kind, source_id)
);

CREATE TABLE mb_context.context_chunks (
  tenant        text        NOT NULL,
  id            bigserial   PRIMARY KEY,
  scope         text        NOT NULL,
  source_kind   text        NOT NULL,
  source_id     text        NOT NULL,
  version_id    text        NOT NULL,
  is_current    boolean     NOT NULL DEFAULT true,
  chunk_index   integer     NOT NULL,
  parent_id     text,                 -- группировка чанков одного раздела/главы для расширения
  modality      text        NOT NULL, -- text | transcript | ocr | vision | table_schema | db_catalog | summary
  title         text        NOT NULL DEFAULT '',
  section_path  text        NOT NULL DEFAULT '', -- "Договор Ромашка > 3. Оплата"
  body             text        NOT NULL,
  anchor           jsonb       NOT NULL, -- {kind, page, startMs, endMs, speaker, sheet, row, bbox, lineStart...}
  embedding        halfvec,              -- без жёсткой размерности: поддерживает 768..3072+ dim
  embed_model      text        NOT NULL,
  embed_dims       integer     NOT NULL,
  embed_generation integer     NOT NULL DEFAULT 1,
  tsv_ru           tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('russian', coalesce(title,'') || ' ' || coalesce(section_path,'')), 'A') ||
    setweight(to_tsvector('russian', coalesce(body,'')), 'B')
  ) STORED,
  tsv_en           tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title,'') || ' ' || coalesce(section_path,'')), 'A') ||
    setweight(to_tsvector('english', coalesce(body,'')), 'B')
  ) STORED,
  tsv_simple       tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce(title,'')), 'A') ||
    setweight(to_tsvector('simple', coalesce(body,'')), 'B')
  ) STORED,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Частичный HNSW-индекс создаётся под активную пару (embed_generation, embed_dims) через CONCURRENTLY:
-- CREATE INDEX CONCURRENTLY idx_chunks_hnsw_gen1 ON mb_context.context_chunks
--   USING hnsw ((embedding::halfvec(1024)) halfvec_cosine_ops) WITH (m = 16, ef_construction = 128)
--   WHERE is_current = true AND embed_generation = 1;
CREATE INDEX idx_chunks_scope_source ON mb_context.context_chunks (tenant, scope, source_id, version_id, embed_generation);
CREATE INDEX idx_chunks_tsv_ru ON mb_context.context_chunks USING GIN (tsv_ru) WHERE is_current = true;
CREATE INDEX idx_chunks_tsv_en ON mb_context.context_chunks USING GIN (tsv_en) WHERE is_current = true;

-- Партиционируемый по месяцам журнал извлечения (для воспроизводимости, без текстов в Cortex)
CREATE TABLE mb_context.retrieval_log (
  tenant        text        NOT NULL,
  run_id        text        NOT NULL,
  turn_seq      integer     NOT NULL,
  mode          text        NOT NULL CHECK (mode IN ('ambient','tool')),
  context_ids   text[]      NOT NULL,
  chunk_ids     bigint[]    NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
) PARTITION BY RANGE (created_at);
```

---

## 8. Мультимодальный ингест и качество чанкинга

Главный принцип: **не всё нужно векторизовать как плоский текст — каждый тип данных храним в той форме, в которой его лучше всего спрашивать**.

| Тип источника | Представление в `.derived/` (S3) | Что индексируем в `mb_context` | Якорь цитаты (`Anchor`) | Как агент спрашивает |
|---|---|---|---|---|
| **Документы** (PDF, DOCX, MD, HTML, код) | Структурный разбор `.derived/{path}.blocks.json` (страницы PDF отдельно, **без** `mergePages: true`, заголовки DOCX/MD, строки кода) + `.txt`. | Структурные чанки (350–500 токенов, overlap 10%) + `parent_id` раздела + `tsv_*` + `halfvec`. | `{ kind: "pdf", page, quote }` / `{ kind: "doc", heading, paragraph }` / `{ kind: "code", lineStart, lineEnd }` | `context.search` + `context.read` |
| **Изображения и сканы PDF** | Прогон через существующий VLM-контур (`armada` / `qwen3.8-vl`, сейчас только on-demand в `image.analyze`) и/или OCR → `.derived/{path}.vision.json` (OCR-текст, описание, таблицы/графики, регионы) + `.txt` с кэшем по `sha256`. | Чанки по OCR-тексту и VLM-описанию (`tsv_*` + `halfvec`). Опционально image-эмбеддинг для поиска похожих картинок. | `{ kind: "image", bbox?: [x,y,w,h], page? }` | `context.search`; при нужде деталей — `image.analyze` |
| **Таблицы** (XLSX, CSV) и **Записи** | Вынести парсер из `page-tools.ts` в общий пакет. `.derived/{path}.schema.json` (листы, колонки, типы, мин/макс, 5 примеров строк, описание). **Ячейки файлов не режутся в векторы.** | **Гибрид:** векторизуются **схема, названия листов/колонок и описание**. Загруженные файлы XLSX/CSV запрашиваются read-only через **DuckDB** в воркере `tools-docs` поверх S3 (без нагрузки на PG); редактируемые живые таблицы/заметки агента (эволюция §11.4) хранятся в PG `mb_context.datasets` (JSONB). | `{ kind: "table", sheet, rowStart, rowEnd, col? }` | `context.search` → `context.query` |
| **СУБД и ERP** (`mcp-toolbox`, Jira, SAP B1) | **Данные не копируются.** Интроспекция (`{id}_tables` / DDL) строит **семантический каталог**: таблицы, колонки, FK, курируемые описания, примеры безопасных запросов. | Векторизуется и индексируется **каталог схем** с привязкой к `connectionId` и `allowedTools`. | `{ kind: "db", connectionId, table, sql? }` | `context.search` → существующий MCP `{id}_sql` с `Intersection Law` и `approval` |
| **Переписка (треды / диалоги)** | Сообщения уже в `search_documents`. Дополнительно по паузе треда — **выжимки решений, фактов и договорённостей** (дешёвая локальная LLM). | Чанки по окнам переписки и по выжимкам решений (`tsv_*` + `halfvec`). | `{ kind: "message", threadId, messageId, seq }` | `context.search` |
| **Аудио / видео** *(ОТЛОЖЕНО — Post-MVP)* | Зарезервировано на будущее: ASR (`llm.stt_model`) → `.derived/{path}.transcript.json` (`[{ startMs, endMs, speaker?, text }]`) + `.txt`. | Зарезервированы `source_kind='audio'` и `modality='transcript'` в схеме `mb_context` (реализация вынесена за рамки текущих этапов). | `{ kind: "audio", startMs, endMs, speaker? }` | `context.search` + `context.read` |

### Два приёма качества поиска (критично для русского корпоративного текста)

1. **Контекстные заголовки чанков (Contextual Chunk Headers):** перед расчётом эмбеддинга в начало текста чанка добавляется структурный префикс:
   `[Контекст: Q4 Ромашка | Файл: contract-v2.pdf | Раздел: 3.2 Штрафы | Стр. 4]\n<текст абзаца>`
   Тогда фраза «он обязуется выплатить 0.1% за каждый день просрочки» при поиске «штраф Ромашка» находит нужный абзац, даже если в самом абзаце нет слова «Ромашка» и «штраф».
2. **Parent-Child расширение:** векторный поиск идёт по компактным чанкам (высокая точность), а при выдаче (или `context.read`) при необходимости подтягиваются соседние чанки (`chunk_index - 1 .. + 1`) или весь родительский раздел (`parent_id`), чтобы модель не видела обрывки таблиц и списков.

### Конвейер `IngestWorkflow` (Temporal)

- Workflow **`ingestSourceWorkflow`** (`ingest/{tenant}/{scope}/{sourceId}@{versionId}`, дедупликация по `sha256`!) и **`reindexContextWorkflow`** (фоновая blue/green переиндексация при смене модели эмбеддингов без простоя).
- Очереди воркеров: **`tools-embed`** (батч-эмбеддинги), расширение **`tools-docs`** (постраничный PDF, схемы XLSX, read-only DuckDB, кэш VLM). Очередь `tools-asr` зарезервирована под отложенный этап аудио.

---

## 8.1 Настройка модели эмбеддингов в Cortex (`/settings/llm`)

В `megabrain-cortex/admin/components/sections/llm-settings.tsx` уже есть системные карточки над списком LLM-подключений (`<EngineSettings />` → `llm.harness_engines`, `<HarnessModel />` → `llm.harness_model`). По точно такому же паттерну добавляется отдельный параметр **`<EmbeddingSettings />`** (ключ `SystemSetting`: **`llm.embedding_model`**).

### Пресеты + локальный адрес + переиспользование подключения

Все поддержанные провайдеры работают по единому OpenAI-совместимому протоколу **`POST {baseUrl}/embeddings`** — в `megabrain-core` нужен всего **один** клиент эмбеддингов без раздувания SDK.

| Режим / Пресет | `baseUrl` (автоподстановка) | Предложенные модели (выбор или ручной ввод) | Типовая размерность | Что вводит админ |
|---|---|---|---|---|
| **OpenAI** (`openai`) | `https://api.openai.com/v1` | `text-embedding-3-small`, `text-embedding-3-large` | 1536 / 3072 (или 1024 Matryoshka) | Только API-ключ |
| **Voyage AI** (`voyage`) | `https://api.voyageai.com/v1` | `voyage-3.5`, `voyage-3-large`, `voyage-multilingual-2` | 1024 | Только API-ключ |
| **Cohere** (`cohere`) | `https://api.cohere.ai/compatibility/v1` | `embed-multilingual-v3.0`, `embed-v4.0` | 1024 | Только API-ключ |
| **Jina AI** (`jina`) | `https://api.jina.ai/v1` | `jina-embeddings-v3` | 1024 | Только API-ключ |
| **Mistral** (`mistral`) | `https://api.mistral.ai/v1` | `mistral-embed` | 1024 | Только API-ключ |
| **OpenRouter** (`openrouter`) | `https://openrouter.ai/api/v1` | `baai/bge-m3`, `openai/text-embedding-3-small`, `qwen/qwen3-embedding-8b` | 1024 / 1536 | Только API-ключ |
| **Локальный / свой сервер** (`local`) | вводит админ (подсказки: `vLLM`, `HF TEI`, `Ollama`, `Armada`) | `BAAI/bge-m3`, `Qwen/Qwen3-Embedding-4B`, `intfloat/multilingual-e5-large` или любая другая | автоопределяется на Probe | Адрес + модель (токен опционален!) |
| **Из существующего LLM-подключения** (`connection`) | берёт `baseUrl` и `secretRef` из выбранного `LlmConnection` | модель из подключения | автоопределяется на Probe | 0 новых ключей |

### Контракт хранения, секреты и Probe (автоопределение размерности)

```json
// SystemSetting key = 'llm.embedding_model' (в БД только ссылка на секрет, НИКОГДА сам ключ!)
{
  "enabled": true,
  "mode": "preset",              // "preset" | "local" | "connection"
  "preset": "openai",            // null для local / connection
  "connectionId": null,          // заполняется при mode = "connection"
  "baseUrl": "https://api.openai.com/v1",
  "secretRef": "megabrain/llm/embedding#apiKey", // OpenBao KV v2 (или null для локального без ключа)
  "model": "text-embedding-3-small",
  "dimensions": 1536,            // автоопределяется на Probe (или явно для Matryoshka)
  "batchSize": 64,
  "generation": 1,               // инкрементируется при смене model или dimensions
  "checkedAt": "2026-12-12T18:10:00Z"
}
```

**Ключевые механики в Cortex (`src/modules/llm/`):**
1. **Хранение ключа:** аналогично `llmSecretPath` (`megabrain/llm/{id}`), токен пишется в OpenBao по пути `megabrain/llm/embedding` (`#apiKey`), в консоль возвращается только `hasKey: boolean`. Для локальных серверов в закрытом периметре (TEI/Ollama/vLLM) ключ необязателен.
2. **Кнопка «Проверить» (`POST /api/v1/admin/settings/llm/embedding/probe`):** шлёт реальный тестовый запрос `POST {baseUrl}/embeddings` с короткой строкой `"megabrain probe"`. Проверяет доступность адреса, валидность ключа, что модель реально умеет `/embeddings`, замеряет латентность и **автоматически читает `data[0].embedding.length`** → подставляет точную размерность `dimensions` без ручного угадывания.
3. **Защита при смене модели:** если админ меняет `model` или `dimensions` при уже работающем индексе, UI показывает `<Confirm>` (*«Смена модели запустит фоновую переиндексацию контекстов; до её завершения поиск продолжит работать на текущем индексе»*). Cortex увеличивает `generation`, пишет запись в `audit_record` (`llm.embedding_model_set`) и публикует `llm.embedding_model_changed` в `mb.cortex.events`.
4. **Внутренний API для `megabrain-core`:** `GET /internal/v1/llm-connections/embedding` (под `@Internal('internal:runtime')`, аналогично `/internal/v1/llm-connections/engines`). Воркер кэширует настройку на 30 сек (со сбросом по `mb.cortex.events`) и забирает ключ из OpenBao по `secretRef`. Если параметр не включён (`enabled: false`), система спокойно работает в FTS-режиме без ошибок (для локального стенда также есть fallback через `MB_EMBEDDING_URL`/`MB_EMBEDDING_MODEL`/`MB_EMBEDDING_API_KEY`).
5. **Единый шаблон на будущее:** по этому же образцу добавляются опциональные карточки **`llm.reranker_model`** (Cohere / Jina / локальный `bge-reranker-v2-m3`) и — когда вернёмся к отложенной задаче аудио — **`llm.stt_model`** (OpenAI `whisper-1` / локальный `faster-whisper`).

---

## 9. Как контекст работает в чате: Ambient + инструменты `context.*`

### 9.1 Cache-safe Ambient Retrieval

```
  Запрос пользователя в чате / треде
                 |
                 v
  Activity retrieveContext (tools-space) внутри agentWorkflow (под patched("context-ambient-v1")):
  - Строит EffectiveContextPlan на сервере
  - Гибридный поиск (FTS + pgvector halfvec + RRF + опц. rerank), бюджет ~2500-3500 токенов (top-6)
  - Вставляется в ТЕКУЩИЙ user-turn (НЕ в systemPrompt -> сохраняет KV-cache LLM!)
    в блоке <context_snippets untrusted="true"> с ID [S1], [S2]...
  - В сохранённой истории harness остаются только компактные ссылки (не раздувает >256 KiB Temporal!)
                 |
                 v
  При необходимости агент вызывает context.*@1 -> ответ со ссылками [1], [2] -> citations[] в стриме
```

Дополнительный выигрыш: автоматически закрывается текущий пробел `SpaceThreadWorkflow`, где агенту выдавались гранты только на вложения *последнего* сообщения треда.

### 9.2 Платформенные инструменты `context.*@1`

Регистрируются в Cortex `tool-registry` как **`managedByPlatform = true`, `autoAttach = 'client-facing'`** (по образцу `doc.{create,read,edit}@1` в `platform-tools.ts`), поэтому доступны в каждом чате и агенте фермы без ручной правки `AgentSpec`:

| Инструмент | Очередь | Risk | Назначение |
|---|---|---|---|
| `context.search@1` | `space` | `read` | Гибридный поиск по `EffectiveContextPlan` запуска (`query`, `contextIds?`, `levels?`, `modalities?`, `dateFrom?`, `k?`). Возвращает чанки с `anchor`, `citationId`, `verified`, `untrusted: true`. Заменяет нереализованный `space.search`. |
| `context.read@1` | `space` | `read` | Чтение полного фрагмента по `sourceRef` + `anchor` (страницы PDF `3-5`, раздел DOCX, строки таблицы; на будущее — отрезок транскрипта) из `.derived/`. |
| `context.list@1` | `space` | `read` | Оглавление доступных контекстов, источников и подключённых БД («что вообще есть по проекту?»). |
| `context.query@1` | `docs` | `read` | Гибридный структурный запрос (фильтрация, группировка, агрегация): для файлов XLSX/CSV — read-only **DuckDB** в воркере поверх S3; для редактируемых таблиц/заметок агента — `mb_context.datasets` (JSONB в PG). Для внешних БД возвращает релевантные таблицы каталога и указывает MCP-инструмент `{conn}_sql` (со своим `RiskClass` и `approval`). |
| `context.save@1` | `space` | `write` | Создать именованный контекст или добавить в него источники (с подтверждением пользователя). |
| `context.share@1` | `space` | `write` | Поделиться контекстом в другой чат/Space (`live` или `snapshot`) — **всегда `approval: always`**, т.к. расширяет круг видимости. |

---

## 10. Шаринг контекста и безопасность

### Режимы шаринга
- **Живая ссылка (`live`):** целевой чат/Space видит `context:{id}` в реальном времени (новые файлы появляются автоматически).
- **Снимок (`snapshot`):** замороженный `context_snapshot` (фиксированный список `sourceId@versionId` на момент шаринга) — идеально для передачи на согласование и аудита.

### Матрица угроз и защиты

| Угроза | Защита в Megabrain |
|---|---|
| **Утечка личного в общий Space («утечка через ответ»)** | В общем треде Space `personal:{userId}` **никогда** не попадает в ambient-поиск и `context.search`. Только явное прикрепление/шаринг в Space. |
| **Prompt injection в документах** | 1) Все чанки обёрнуты в `untrusted: true`. 2) В `packages/workflows/src/agent/policy.ts` добавляется **`untrustedContextReadInTurn`** (аналог `localReadInTurn`): если в ход попал фрагмент шаренного/корпоративного контекста, любой инструмент класса `external`/`irreversible` принудительно эскалируется на согласование. |
| **Эскалация прав при шаринге БД** | `context_shares` открывает только статические источники (`search, read`, без `can_reshare` по умолчанию). Живые БД/MCP всегда проходят полное **Intersection Law** (`User ∩ Agent ∩ Space ∩ Connection`). |
| **Просачивание чужих чанков при HNSW** | `FORCE RLS` по `mb.tenant` + серверный фильтр по `EffectiveContextPlan` + `pgvector 0.8+` `iterative_scan`. |
| **Отзыв доступа и увольнение** | Отзыв `context_shares` — строго ACID в `mb_context`. Отзыв участника/пользователя в Cortex (`mb.cortex.events` → `mb:space-revoked`) мгновенно закрывает поиск и превью. При увольнении (`ShutdownService.disableUser`) контексты Space переходят вместе со Space ближайшему `unit-head`. |
| **Удаление и комплаенс** | Удаление файла в Space DB → fast-path delete (<10 мс) + `space_outbox` → гарантированное удаление чанков и `.derived/`. |

---

## 11. UX в `megabrain-client`: «пользуются, даже не понимая»

**Принцип прогрессивного раскрытия (ноль ML-жаргона в UI):**
- **Уровень 0 (90% сотрудников):** просто бросают файлы/скриншоты/Excel в чат и задают вопросы. Видят тихий индикатор индексации на чипе файла и кликабельные цитаты `[1] [2]` в ответе.
- **Уровень 1 (осознанный шаринг):** над композером в `Dialog` (`app.tsx`) и `SpaceThreadView` (`space-thread.tsx`) — компактная строка **`<ContextBar>`** (`Контекст: [Тред] [Q4 Ромашка] [Компания] [+]`) + кнопка «Поделиться в чат…» (`live`/`snapshot`).
- **Уровень 2 (владельцы и кураторы):** вкладка **«Контексты»** в `SpaceWorkspace` (`space-workspace.tsx`, рядом с `Треды | Файлы | Агенты и MCP | Участники`) и раздел **`/contexts`** в Cortex Admin Console (рядом с `/spaces` и `/databases`) с метками `Verified`, сроком актуальности и привязкой к `Department`.

### 60%-сплит превью с якорями (строго по `AGENTS.md`)

```
+-------------------------------------------+--------------------------------------------------+
| # Pricing & Proposal           [Space Q4] |  PREVIEW (60% right split, FilePreviewPane)      |
|-------------------------------------------|  Регламент закупок 2026.pdf      [Стр. 4 / 18]   |
| @analyst (v3)  14:18                      |  ----------------------------------------------  |
|   В допсоглашении указана скидка 7% при   |  4.2. Полномочия согласования скидок             |
|   предоплате [1], но по регламенту >5%    |                                                  |
|   нужен акцепт CFO [2]. По прайсу маржа   |  >> При предоставлении скидки свыше 5% от        |
|   составит 18.4% [3].                     |  >> базового прайс-листа требуется письменный    |
|                                           |  >> акцепт финансового директора (CFO).          |
|   Источники:                              |                                                  |
|   [1] addendum-scan.png (область п. 2)    |  [Verified · Компания]  [Добавить в контекст...] |
|   [2] Регламент закупок, стр. 4 (Verified)|                                                  |
|   [3] price-q4.xlsx · Лист "Q4", стр. 14  |                                                  |
|-------------------------------------------|                                                  |
| Контекст: [Тред] [Q4 Ромашка] [Компания]+ |                                                  |
| [Вложения...]                             |                                                  |
| > Сообщение...                     [Send] |                                                  |
+-------------------------------------------+--------------------------------------------------+
```

**Ключевые технические детали клиента:**
- `renderer/lib/markdown.tsx`: безопасный парсинг цитат в React-кнопки без сырого HTML.
- `<ContextBar>` адаптивно показывает чип `[Департамент]` только если у отдела пользователя есть опубликованный контекст.
- `FilePreviewPane` (`w-[60%]`, `markdown-preview.tsx`): единый `PreviewAnchor` (`page`, `bbox`, `sheet/row`, `lineStart`, и резерв `timecodeMs` под отложенное аудио); PDF/изображения/XLSX открываются в панели, а не в ОС `files.open()`.
- **PDF по страницам (под `worker-src 'none'`):** уйти от `mergePages: true` в `executor/extract.ts`; рендер через изолированный `WebContentsView` (по образцу `PagePreviewManager`) либо постраничный просмотрщик.
- **Изображения:** зум + SVG-оверлей подсветки `bbox` поверх `<img>`.
- **Таблицы (XLSX/CSV):** табличный просмотрщик с вкладками листов и скроллом на строку вместо `<pre>`.
- **Окклюзия и тесты:** модалка выбора цели при шаринге обязана вызывать `usePagePreviewOcclude(open)`; обновить `docs/architecture.md` (требует `architecture-doc.test.ts`) и все 9 словарей `i18n` (включая RTL для `ar`/`ur`).
- *(Отложено — аудио):* при возврате к аудио потребуется `AudioPreviewPane` со стримингом через кастомную main-схему (`Range`-запросы), чтобы не ослаблять CSP `media-src 'self'`.

---

## 12. Этапы внедрения

| Этап | Что делаем (Core / Cortex / Client) | Ценность |
|---|---|---|
| **Этап 1 — «Умный Space» (MVP)** | Схема `mb_context` + опциональный `MB_CONTEXT_DB` (по умолчанию 1 БД, без cross-DB FK); `pgvector 0.8+` (динамический `halfvec` + `embed_generation` HNSW + `iterative_scan`); `space_outbox` + `mb.space.events`; карточка **`llm.embedding_model`** в Cortex `/settings/llm` (пресеты OpenAI/Voyage/Cohere/Jina/Mistral/OpenRouter + локальный URL + переиспользование `LlmConnection` + Probe с автоопределением размерности + Vault `secretRef`); `IngestWorkflow` для документов (постраничный PDF, DOCX, MD, HTML, код) и тредов с Contextual Chunk Headers (файл треда сразу в контексте Space + `origin_thread_id` boost); гибридный RRF-поиск + graceful degradation; платформенные `context.search/read/list@1` (`autoAttach='client-facing'`); cache-safe ambient retrieval (`patched()`) + `untrustedContextReadInTurn` + строгая изоляция `personal:{userId}` от Space; цитатные чипы и переход в 60%-превью. | Сотрудник кидает документы в Space и сразу получает ответы со ссылками на страницы — без настроек. Админ подключает эмбеддинги за 30 секунд. Опция выноса в отдельную БД работает с первого дня. |
| **Этап 2 — Изображения, сканы и выжимки тредов** | Кэширование VLM/OCR-описаний изображений и сканированных PDF в `.derived/` (переиспользуя контур `image.analyze`/`armada`); фоновые выжимки решений/фактов из длинных тредов; `bbox`-оверлей и зум изображений в 60%-превью. | Скриншоты, сканы договоров и длинные обсуждения становятся полноправной частью памяти Space. |
| **Этап 3 — Именованные контексты и шаринг** | `contexts`, `context_members`, `context_shares`, `context_snapshots`; `context.save@1` и `context.share@1` (`approval: always`); `<ContextBar>` над композером, вкладка «Контексты» в Space, шаринг `live`/`snapshot`, мгновенный отзыв через `mb:space-revoked`. | Команды собирают подборки по проекту и делятся ими между чатами и Space одним кликом. |
| **Этап 4 — Таблицы (DuckDB + Datasets) и живые БД** | Вынос парсера CSV/XLSX из `page-tools.ts`, профилирование схем; гибридный `context.query@1` (read-only **DuckDB** в `tools-docs` для файлов XLSX/CSV + `mb_context.datasets` JSONB в PG для редактируемых записей агента); автоинтроспекция БД `mcp-toolbox` (`{id}_tables`) в семантический каталог; табличный просмотрщик в 60%-превью. | Агент сам находит нужный Excel или корпоративную БД и считает цифры без копирования БД в векторы. |
| **Этап 5 — Контекст Департамента и Компании + масштаб** | Наследование по `Department.ancestors[]` + адаптивный чип Департамента в `<ContextBar>`; раздел `/contexts` в Cortex Admin Console; кураторы, `Verified`, `expires_at`, правила `sensitivity` в `TenantPolicy`; опция `MB_CONTEXT_DB_READ_URL`, карточка `llm.reranker_model` и профиль `pgvectorscale` для крупных инсталляций. | Единая управляемая корпоративная память с запасом масштабирования. |
| **Отложено (Post-MVP) — Аудио / видео (ASR)** | Карточка `llm.stt_model` в Cortex `/settings/llm`, очередь `tools-asr` (Whisper + опциональная диаризация), расширение `uploadFileTypes` на аудио, `.derived/{path}.transcript.json`, `AudioPreviewPane` (кастомная main-схема под CSP `media-src 'self'`). Архитектурные слоты в `mb_context` уже заложены. | Записи созвонов и голосовые сообщения с цитатами по таймкоду. |

---

## 13. Сводка зафиксированных решений

1. **Postgres-first (`pgvector 0.8+`):** динамический `halfvec` (до 4000 dim), частичный HNSW-индекс по `embed_generation` (blue/green смена модели без простоя), `hnsw.iterative_scan`, гибрид RRF с `tsvector`/`pg_trgm`; резерв масштабирования на `pgvectorscale` / `pg_search`.
2. **Топология БД:** по умолчанию одна БД (схема `mb_context`, отдельный пул и таймауты); опционально — отдельный сервер PostgreSQL (`MB_CONTEXT_DB`) и read-реплика (`MB_CONTEXT_DB_READ_URL`), с нулём cross-DB FK, консистентностью через `space_outbox` + fast-path delete (<10 мс) и graceful degradation до `search_documents`.
3. **Настройка модели эмбеддингов в Cortex `/settings/llm` (`llm.embedding_model`):** отдельная карточка по образцу `llm.harness_model` — пресеты популярных провайдеров (достаточно токена), локальный/OpenAI-compatible URL или переиспользование существующего `LlmConnection`; секрет в OpenBao (`megabrain/llm/embedding#apiKey`); Probe с автоопределением `dimensions`.
4. **Иерархия и UX видимости:** 4 уровня (`Чат/Тред -> Space -> Департамент -> Компания` + изолированный `Личный`). Файл, загруженный в тред Space, сразу индексируется в контекст всего Space с повышенным весом в родном треде (`origin_thread_id`). Уровень «Департамент» опирается на `Department.ancestors[]` в Cortex и отображается в `<ContextBar>` только если у отдела есть опубликованный контекст.
5. **Безопасность:** строгая изоляция `personal:{userId}` от общих Space (никакого автоподмешивания), `untrustedContextReadInTurn` в `policy.ts`, двухконтурная приватность (контент и векторы никогда не попадают в Cortex и `mb.agent.events`).
6. **Таблицы — гибрид:** файлы XLSX/CSV запрашиваются read-only через DuckDB в воркере `tools-docs` (поверх S3), редактируемые таблицы/заметки агента живут в PG `mb_context.datasets` (JSONB).
7. **Аудио (ASR):** помечено как отложенная задача (Post-MVP); в схеме БД и типах якорей заложены слоты, чтобы добавить его позже без миграционной ломки.
