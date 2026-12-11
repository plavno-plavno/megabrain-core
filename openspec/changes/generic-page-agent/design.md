# Design

## Context

Мотивация, перечень изменений и отложенные возможности описаны в `proposal.md`; наблюдаемое поведение и инварианты зафиксированы в `specs/{page-sandbox,page-generation,page-skills-pack}/spec.md`.

Текущее состояние `megabrain-core`, на которое опирается дизайн:
- **Очереди и маршрутизация инструментов (`packages/contracts/src/tool-classes.ts`, `packages/workflows/src/agent/dispatch.ts`):** определены 8 очередей (`llm`, `mcp`, `web-fetch`, `docs`, `space`, `system`, `device`, `notify`); очередь `sandbox` из концепта §12 ещё не включена в `TOOL_QUEUES` и `ToolRegistration.tools[].queue` (`packages/contracts/src/cortex.ts`).
- **Универсальный цикл (`packages/workflows/src/agent/agent-workflow.ts`, `types.ts`):** `AgentWorkflow` исполняет и `harness`, и `farm`-запуски, маршрутизируя инструменты через `routeTool` и единую activity `executeTool` (`packages/activities/src/tools/execute.ts`). Сейчас `artifactOf` извлекает карточку артефакта только из `space.save_artifact`, `ExecuteToolInput` не передаёт `spaceId`/`threadId`/`streamKey`, а любой `farm`-запуск с заданным `input.parent` отправляет `task.update` и `taskResultSignal` родителю.
- **Vision-резолвер (`packages/activities/src/tools/builtin/image-analyze.ts`, `packages/worker/src/runtime.ts`):** `selectVisionModelRefs` и `resolveVisionModels` уже выбирают доступные vision-модели из подключений LLM Cortex с fallback по списку.
- **Хранилище Space (`packages/contracts/src/space.ts`, `packages/space/src/server.ts`):** `POST /v1/artifacts` сохраняет файлы в папку запуска `artifacts/{agent}/{run}/` без отдельного гранта; сейчас `SaveArtifactRequest.content` ограничен `10_000_000` символами, а Fastify `bodyLimit` равен `12 * 1024 * 1024` байт.
- **Протокол и шлюз (`packages/contracts/src/protocol.ts`, `packages/stream/`, `packages/gateway/src/connection.ts`):** `StreamHub` и `ClientConnection` прозрачно доставляют любые события `StreamEvent` с курсором и догоном по `stream.resume`.
- **Авторизация (`packages/cortex-stub/src/{permissions,server}.ts`, `fixtures/stub.json`):** `narrowToParent` пересекает инструменты дочернего запуска с инструментами родителя; поддержки `systemOnly`-инструментов и системных агентов пока нет.
- **Прототип песочницы (`/mnt/sata/negabrain/features/smart-sandbox/`):** реализованы headless Electron `45.7.0` OSR-сервер (`server.ts`, `agent-preview.ts`), сторож зависаний `window.__sandboxTick`, 9 правил вёрстки (`checks.ts`), axe-core (`critical`), многофайловая сборка Vite и базовый 409-шлюз `/snapshot`; §3.5 прототипа предполагал LangGraph.

Жёсткие ограничения:
- Контур air-gap без интернета в рантайме; версия Electron `45.7.0` должна совпадать в `@megabrain/page-sandbox` и `megabrain-client`.
- Payload Temporal ограничен ~2 МБ: скриншоты, крупные датасеты и собранный HTML до 10 МБ не должны проходить через историю workflow — передаются только `blob://`-ссылки S3 и пути Space.
- В `docs/concept/megabrain2-concept.md` раздел `11.6` уже занят («Права агентов: гранты», на него ссылаются `harness`, `user-space` и §4.5), поэтому новый раздел «Генерация страниц (`page-builder`)» добавляется как **§11.5.1** (подсекция §11.5 «Артефакты»), сохраняя обратную совместимость всех ссылок §11.6–§11.9.

## Goals / Non-Goals

**Goals:**
- Встроить 6-фазный цикл `page-builder` в существующий Temporal `AgentWorkflow` и `AiSdkModelPort` без внедрения второго оркестратора.
- Превратить прототип `features/smart-sandbox` в пакет `@megabrain/page-sandbox` с однофайловой сборкой HTML ≤ 10 МБ, поведенческим раннером `page.behave`, расширенными детерминированными проверками и жёстким конечным автоматом шлюзов.
- Развести выполнение по очередям (`system` для `page.create`, `sandbox` для сборки/проверок/снапшота, `llm` для VLM-ревью `page.review`) так, чтобы контейнер песочницы не имел сетевого доступа и LLM-ключей, а агент не мог обойти шлюзы.
- Поставить 7 адаптированных скиллов `@megabrain/page-skills` с контролем дрифта и 17 компонентов Page Kit в шаблоне песочницы.
- Обеспечить обратную совместимость всех существующих workflow, личных harness и общих Spaces.

**Non-Goals:**
- Двусторонний Submit-мост (`megabrain.submit`) и интерактивные скиллы с возвратом данных агенту, корпоративные темы per-org, экспорт PDF/PPTX, прогрессивный стрим снапшотов, пул с автоскейлингом (см. `proposal.md` — «Что отложено на следующие этапы»).
- Изменение логики реального `megabrain-cortex` или UI `megabrain-client` (в данном репозитории обновляются контракты, `cortex-stub` и документация межрепозиторных контрактов).

## Decisions

### 1. Оркестрация 6-фазного цикла в Temporal `AgentWorkflow` (вместо LangGraph)

`page-builder` исполняется существующим `agentWorkflow` (`packages/workflows/src/agent/agent-workflow.ts`) в режиме `kind: "farm"` поверх `AiSdkModelPort`, полностью заменяя §3.5 `features/smart-sandbox/ARCHITECTURE.md`.

```mermaid
flowchart LR
    P["Родительский агент<br/>(harness / доменный)"] -- "registry:page.create@1<br/>(tools-system)" --> PC["page.create activity"]
    PC -- "child AgentWorkflow<br/>(farm: page-builder)" --> WF["page-builder<br/>6-фазный цикл"]
    WF -- "page.{load_data,write_files,<br/>build,behave,check,snapshot}" --> SBX["tools-sandbox<br/>(Electron 45.7.0, --network none)"]
    WF -- "page.review@1" --> LLM["tools-llm<br/>(VLM resolver)"]
    SBX -- "screenshots PNG" --> S3[("S3 BlobStore")]
    LLM -- "read PNG" --> S3
    SBX <--> REDIS[("Redis<br/>mb:page-session:*")]
    LLM -- "trusted review gate" --> REDIS
    SBX -- "save .html + .report.json" --> SPACE["@megabrain/space"]
    PC & SBX & LLM -- "page.progress" --> STREAM["Parent Redis Stream"]
```

- **Обоснование:** переиспользуются долговечность Temporal, Continue-As-New, аудит `mb.agent.events`, продление токенов, мгновенная отмена по `mb.cortex.events` (`user.disabled`, `agent.stopped`, `space.member_removed`, `space.archived`) и версионирование воркеров.
- **Альтернатива:** запуск LangGraph-сервиса (`ARCHITECTURE.md` §3.5). Отклонена: вводит второй движок состояния, дублирует отмену, квоты, аудит и авторизацию Cortex.
- **Тихий режим дочернего запуска в `AgentRunInput` (`packages/workflows/src/agent/types.ts`):** добавляется опциональное поле `delegated?: { parentRunId: string; silent?: boolean }`. При `delegated.silent === true`:
  - `run.started` в `mb.agent.events` всё равно фиксирует `parentRunId`;
  - дочерний workflow не шлёт сырые `assistant.delta`, `tool.started`, `task.update` и `taskResultSignal` в родительский поток (чтобы не дублировать сообщения и внешние уведомления);
  - пользователь получает структурированные события `page.progress` напрямую в родительский `streamKey` и итоговую карточку в `tool.finished.artifact` родителя.
- **Детерминизм replay:** ветвления `delegated?.silent` в `agentWorkflow` закрываются `patched("page-delegated-child")` и проверяются в `packages/workflows/src/replay.test.ts`.

### 2. Инструмент делегирования `registry:page.create@1` и модель `systemOnly`

- **Маршрутизация и таймаут:** `page.create` регистрируется в `REGISTRY_QUEUES` (`packages/contracts/src/tool-classes.ts`) на очереди `"system"`. Поскольку генерация с 1–5 итерациями длится 1–10 минут, а стандартный `QUEUE_ACTIVITY_OPTIONS.system` имеет `startToCloseTimeout: "1 minute"`, в `packages/workflows/src/agent/dispatch.ts` вводится таблица `TOOL_ACTIVITY_OVERRIDES` с переопределением для `"page.create"`: `startToCloseTimeout: "15 minutes"`, `heartbeatTimeout: "30 seconds"`, `retry: { initialInterval: "2 seconds", backoffCoefficient: 2, maximumAttempts: 2 }`.
  - **Альтернатива:** захардкодить вызов `executeChild("agentWorkflow")` внутри `agentWorkflow`. Отклонена: нарушает принцип `docs/tools.md` (workflow не знает о конкретных инструментах) и усложняет рефакторинг.
- **Контекст вызова (`ExecuteToolInput` / `ToolCallContext`):** добавляются опциональные `spaceId?: string`, `threadId?: string`, `streamKey?: string`, которые `agentWorkflow` передаёт в `executeTool`. Это позволяет `page.create` знать целевой `parentStreamKey` (личный harness или тред Space) и пространство для грантов без догадок.
- **Жизненный цикл `page.create@1` (`packages/activities/src/tools/builtin/page-create.ts`):**
  1. Валидация канонического входа: `{ brief, kind?, title?, data?, locale?, revise?, maxIterations?: 1..8 (default 5) }`.
  2. Детерминированный `childRunId = run/${ctx.tenant}/page-${sha256(ctx.idempotencyKey).slice(0, 16)}` (гарантирует идемпотентность при повторе activity).
  3. Авторизация `page-builder` в Cortex (`permissions.authorize` с `parentRunId: ctx.runId`, `spaceId`, `threadId`, `dataSources: [...пути data и revise.artifactRef]`); для родительских клиентских запусков (личный harness, каталожный агент из клиента, тред Space) runtime передаёт `clientFacing: true`.
  4. Выдача временных read-грантов в `@megabrain/space` на каждый `data[].path`, `data[].artifactRef` и `revise.artifactRef` (для личного пространства — через токен родителя, для общего Space — через технический токен с `shared:{spaceId}`, как в `space-thread.ts`).
  5. Создание записи сессии в Redis `mb:page-session:{childRunId}` (TTL 1 ч на случай аварийного сбоя) и публикация `page.progress { phase: "analyze", iteration: 0, maxIterations }`.
  6. Старт `agentWorkflow` (`workflowId: childRunId`, `workflowIdConflictPolicy: "USE_EXISTING"`, `taskQueue: farmTaskQueue`, `delegated: { parentRunId: ctx.runId, silent: true }`, поисковые атрибуты `SA_TENANT`, `SA_OWNER`, `SA_KIND="agent_run"`, `SA_AGENT="page-builder"`, `SA_STATUS="running"` и `SA_SPACE` при наличии).
  7. Ожидание `handle.result()` с периодическим `ctx.heartbeat({ childRunId })` каждые 10 с и подпиской на `ctx.signal` (при отмене отправляется `cancelSignal` в `childRunId`).
  8. В `finally`: гашение грантов (`POST /v1/runs/{childRunId}/close`), закрытие/уничтожение сессии песочницы через `SandboxManager.release(childRunId)` и публикация терминального `page.progress` (`done` или `failed`).
  9. Формирование канонического выхода `{ status, artifact?, report?, iterations, summary, childRunId }` строго из доверенной записи последнего снапшота в Redis (а не парсингом свободного текста LLM); `summary` усекается до ≤ 1000 символов. Для заполнения `tool.finished.artifact.page` в `agent-workflow.ts` (`artifactOf`) возвращаемый объект содержит вспомогательные поля или вложенный `artifact` + `pageMeta` (`electron`, `kind`, `reportPath`, `status`, `sha256`), извлекаемые `artifactOf` для `page.create` (аналогично `space.save_artifact`).
- **Контракт `@megabrain/contracts/cortex`, `systemOnly` и `narrowToParent`:**
  - В `packages/contracts/src/cortex.ts` добавляются аддитивные поля, согласованные 1:1 с `megabrain-cortex`: `"sandbox"` в `ToolRegistration.tools[].queue` и опциональное `systemOnly: z.boolean().optional()`; в `AuthorizeRunRequest` — `clientFacing?: boolean` и `dataSources?: string[]`; в `CapabilityTokenClaims` — `can_run_agents?: string[]` и `space_access?: { read: string[]; writePrefix: string }`; в `AvailableAgents.agents[]` — `origin?: "tenant" | "platform"` и `kind?: "custom" | "system"`.
  - Все 8 инструментов (`page.create@1` и 7 низкоуровневых `page.{write_files,load_data,build,behave,check,review,snapshot}@1`) имеют фиксированный платформенный `riskClass: "read"` (`approval: "never"`), причём 7 низкоуровневых регистрируются с `systemOnly: true`.
  - В `packages/cortex-stub/src/permissions.ts` (и в реальном `megabrain-cortex`): обычные агенты никогда не получают `systemOnly`-инструменты; при авторизации системного агента `page-builder` с `parentRunId` проверяется, что родительский запуск обладает `page.create@1` (исключение из `narrowToParent`), после чего `page-builder` получает ровно 7 своих системных `page.*@1` (runtime добавляет `skill.load` и `image.analyze`) и `space_access: { read: dataSources, writePrefix: "artifacts/page-builder/{runId}/" }` без `space.read@1`/`space.save_artifact@1` (что исключает сбой bootstrap на чистой БД и HITL-блокировку по `riskClass: "write"` у `space.save_artifact@1`), без `page.create@1`, `fs.*`, MCP и `web.fetch`. Доступ к Space выполняется внутри `page.load_data@1`, `page.write_files@1` и `page.snapshot@1` через `SpaceClient` от имени дочернего токена.

### 3. Пакет `@megabrain/page-sandbox`, однофайловая сборка и изоляция

Пакет `packages/page-sandbox/` развивает прототип `features/smart-sandbox/` и интегрируется в pnpm-воркспейс `megabrain-core`:
- **Закреплённые версии:** `"electron": "45.7.0"` (точная версия без `^`/`~`, синхронизирована с `megabrain-client`), `react@19.2.0`, `vite@7.2.4`, `tailwindcss@4.1.17`, `@fontsource-variable/inter@5.2.8` (subset Latin + Cyrillic), `axe-core@4.11.0`, `echarts` (tree-shaken SVG-рендерер).
- **Однофайловая сборка Vite:** `template/vite.config.ts` собирает единственный `dist/index.html` с инлайном JS, CSS, subset Inter woff2 и вложенных JSON/SVG (`vite-plugin-singlefile`, `assetsInlineLimit: Infinity`, `cssCodeSplit: false`, `sourcemap: false`). После сборки размер `index.html` сверяется с жёстким лимитом `10 * 1024 * 1024` байт (10 MiB); превышение возвращает `BUNDLE_TOO_LARGE`.
  - **Альтернатива:** оставить многофайловый бандл (`index.html` + `assets/*`) и хранить архив. Отклонена (решение D1): Space хранит один артефакт `text/html`, который одинаково открывается в split-view `megabrain-client` и автономно при скачивании.
- **Усиление защиты шаблона и импортов:**
  - `PROTECTED`: `index.html`, `vite.config.ts`, `tsconfig.json`, `src/main.tsx` и весь каталог `src/kit/` восстанавливаются из read-only шаблона перед каждой сборкой.
  - Белый список путей: `^src/(?!main\.tsx$|kit/)[A-Za-z0-9_\-./]+\.(tsx|ts|jsx|js|css|json|svg|png|jpg|jpeg|webp|woff2)$`; запрещены `..` и симлинки.
  - Rollup-плагин `sandbox-import-guard` в `vite.config.ts` отклоняет на этапе сборки абсолютные импорты вне `appDir/src`, `?raw`/`?url` к путям вне `src/` и `import.meta.glob` за пределами `src/` (закрывает вопрос §10 п. 6 `ARCHITECTURE.md`).
- **Контейнеризация и режимы `SandboxManager` (`packages/activities/src/tools/builtin/page-sandbox-manager.ts`):**
  - **Production-режим (`container`):** запуск эфемерного контейнера `page-sandbox` на `runId` через Docker/CRI API с gVisor (`--runtime runsc-sandbox`), `--network none`, `--read-only`, `--cap-drop ALL`, `no-new-privileges`, UID 10001, `--cpus 2 --memory 2g --pids-limit 512 --shm-size 256m`, общение по unix-сокету `/run/sandbox/{runId}/api.sock` (или внутренней Docker-сети без шлюза с одноразовым Bearer-токеном).
  - **Локальный/CI-режим (`process`):** спаун локального headless-процесса `electron --no-sandbox --ozone-platform=headless ... dist/server.js` на изолированный временный каталог и unix-сокет (удобно для CI и локального стенда без Docker-in-Docker).
  - Ограничитель параллельности `MB_SANDBOX_MAX_CONCURRENT` (по умолчанию 4) в воркере `tools-sandbox`.
  - Все 6 инструментов песочницы (`page.write_files`, `page.load_data`, `page.build`, `page.behave`, `page.check`, `page.snapshot`) исполняются в очереди `tools-sandbox` (`QUEUE_ACTIVITY_OPTIONS.sandbox`: `startToCloseTimeout: "3 minutes"`, `heartbeatTimeout: "30 seconds"`, `retry: { initialInterval: "1 second", backoffCoefficient: 2, maximumAttempts: 2 }`).

### 4. Детерминированные проверки (`page.check@1`) и поведенческий раннер (`page.behave@1`)

- **Экраны и печать (`POST /check`):**
  - Обычные виды страниц: `mobile` (`375×812`, dpr 2, mobile), `narrow` (`699×900`, dpr 1, mobile) и `tablet` (`768×1024`, dpr 2, mobile), `desktop` (`1440×900`, dpr 1).
  - Презентации (`kind === "presentation"`): `deck` (`1920×1080`, dpr 1) и `mobile` (`375×812`) + проверка постраничной печати.
  - Проход печати: `Emulation.setEmulatedMedia({ media: "print" })` поверх `desktop` (или `deck`).
- **Полная матрица правил `page.check`:**
  - *Прототип (`checks.ts`, `agent-preview.ts`):* `page-horizontal-overflow`, `off-viewport`, `text-clipped`, `text-truncated` (warning), `overlap`, `image-broken`, `collapsed-text` (warning), `text-too-small` (warning), `react-error`, ошибки консоли, неперехваченные исключения, `network-blocked`, `navigation-blocked`, `hang`/`crash` по сторожу `window.__sandboxTick`, `axe-core` WCAG 2 A/AA (провал `pass` при `impact === "critical"` **и** при `id === "color-contrast"` с `impact === "serious"`).
  - *Статические проверки итогового HTML и `src/`:*
    - `doc-shell` (error): корректная оболочка `<!doctype html>`, `<html lang>`, `<meta charset="utf-8">`, `<meta name="viewport">`, `<title>` до скриптов и стилей;
    - `net-none` (error): отсутствие внешних `http(s)://`/`ws(s)://` ссылок ресурсов в HTML/CSS/JS + 0 runtime `network-blocked`;
    - `secrets-grep` (error): проверка по регулярным выражениям PEM, `AKIA`, `gh[po]_`, `xox[baprse]-`, `sk-`, `AIza`, JWT `eyJ...`, URL userinfo `://user:pass@`, присваиваний `PASSWORD`/`SECRET`/`TOKEN`/`API_KEY` (с допуском `<REDACTED...>` плейсхолдеров);
    - `no-dangerous-html` (error): запрет `dangerouslySetInnerHTML`, `.innerHTML =`, `.outerHTML =`, `document.write`, `eval(`, `new Function(`;
    - `no-local-storage` (error): запрет `localStorage`/`sessionStorage` в исходниках и перехвате runtime.
  - *DOM/рендер-проверки фундамента и скиллов:*
    - `svg-text-fit` (error): проверка `getBBox()`/`getBoundingClientRect()` каждого SVG `<text>` относительно вмещающей фигуры и `viewBox`, а также переполнения `<foreignObject>`;
    - `mobile-collapse` (error): на 375px и 699px многоколоночные контейнеры сворачиваются в одну колонку без сжатия и горизонтальной прокрутки;
    - `print-layout` (error): в `media=print` нет горизонтального overflow, а в презентациях каждый `<section class="slide">` печатается ровно по одному на страницу;
    - `focus-visible` (error): проход `Tab` по фокусируемым контролам проверяет достижимость с клавиатуры и изменение видимого индикатора фокуса (`outline`/`box-shadow`);
    - `status-not-color-only` (error): статусные бейджи (`[data-status]`) содержат текстовую метку или иконку/форму, а не только цвет;
    - `footer-updated` (error для пересматриваемых видов): наличие `<footer>` с валидным `<time datetime="...">`;
    - `progress-block` (error): элементы прогресс-бара имеют блочную раскладку (не схлопнуты как `inline`);
    - `anchor-scroll-margin` (error): при наличии `position: sticky/fixed` шапки все якоря `[id]`, на которые ведут `a[href^="#"]`, имеют `scroll-margin-top >= headerHeight`;
    - `chart-axes` (error): подписи осей и легенды графиков ECharts SVG не перекрываются и не обрезаются `viewBox`;
    - `data-truncation` (warning, error при скрытом усечении без пометки): при отображении среза данных таблица/дашборд выводит пометку формата «Показано N из M» / «Showing N of M»;
    - `deck-fit` (error для `presentation`): соотношение 16:9 при 1920×1080, отсутствие прокрутки внутри слайда, базовый кегль текста `>= 24px`.
- **Поведенческий раннер `page.behave@1` (`POST /behave`):**
  - Принимает массив до 12 сценариев (до 30 шагов каждый, таймаут шага ≤ 5 с, общий лимит 45 с).
  - Каждый сценарий запускается в **новом** экземпляре `AgentPreview` (чистая in-memory сессия, нулевое протекание состояния).
  - Поддерживаемые шаги: `click`, `type`, `press` (например `ArrowRight`, `Escape`, `n` для презентаций), `select`, `scroll`, `wait`, `assert` (`visible`, `textContains`, `count`, `attr`).
  - На каждом шаге с `checkpoint: true` и на финальном состоянии сценария повторно выполняются детерминированные DOM/runtime-проверки; при ошибке снимается размеченный скриншот и загружается в S3.
- **Обмен скриншотами через S3:** `page.check` и `page.behave` загружают полные PNG в `BlobStore` (`blob://page-sessions/{runId}/{buildHash}/...`) для VLM-ревью и возвращают компактный JSON с `blob://`-ссылками (а не локальные пути контейнера и не base64 в историю Temporal). Для клиентского поля `page.progress.thumbnail` формируется компактная растровая миниатюра (PNG/JPEG/WebP, ≤ 512 КБ, без SVG), которая передаётся либо как Space-относительный путь `artifacts/page-builder/{runId}/...` (основной вариант, чтобы не раздувать Redis Stream — клиент скачивает через `files.download`), либо как растровый `data:` URI (≤ 512 КБ), но никогда как сырой `http(s)://` URL (CSP клиента: `img-src 'self' data:`).

### 5. Конечный автомат жёстких шлюзов и VLM-ревью (`page.review@1`)

Состояние шлюзов хранится для текущего `buildHash` в песочнице и зеркалируется в Redis (`mb:page-session:{runId}`):

| Операция | Очередь | Эффект на автомат шлюзов |
|---|---|---|
| `page.build@1` | `sandbox` | Проверяет `iterations < maxIterations` (иначе `MAX_ITERATIONS_EXCEEDED`); при успехе увеличивает `iterations`, задаёт `buildHash` и сбрасывает шлюзы `check`/`behave`/`review` прежней сборки |
| `page.behave@1` | `sandbox` | Привязывает `{ hash: buildHash, pass, summary }` |
| `page.check@1` | `sandbox` | Привязывает `{ hash: buildHash, pass, errors, warnings, interactiveControls, screenshots }` |
| `page.review@1` | `llm` | Вызывает VLM через `resolveVisionModels`, вычисляет 8 оценок и `pass = overall >= 4 && min >= 3 && kindChecksPassed`, доверенно записывает вердикт в Redis и `POST /gate/review` песочницы |
| `page.snapshot@1` | `sandbox` | Без `force: true` проверяет совпадение `buildHash` и `pass === true` для `check`, `review` и (если `interactiveControls > 0` или `kind ∈ {presentation, dashboard, comparison}`) `behave`; иначе возвращает 409 / `GATE_NOT_MET`. С `force: true` публикует со статусом `best_effort` |

- **Безопасность шлюза `review`:** внутренний маршрут `POST /gate/review` песочницы вызывается исключительно доверенным обработчиком `page.review@1` на воркере `tools-llm` (с использованием токена сессии) и не зарегистрирован как инструмент агента. Агент не может подделать прохождение `review`.
- **Обработка `plan` (фаза 2):** на фазе `plan` агент вызывает `page.write_files@1` с опциональным структурированным полем `plan` (до записи `src/`-исходников); обработчик валидирует схему плана, сохраняет его через `SpaceClient` (`POST /v1/artifacts`) в папку запуска `artifacts/page-builder/{runId}/plan.json`, фиксирует `planPath` в Redis-сессии и отчёте и публикует `page.progress { phase: "plan" }` (без использования `space.save_artifact@1` и без HITL-подтверждений). В режиме `revise` исходный артефакт читается через `page.load_data@1` (с пометкой `untrusted: true`).

### 6. Сохранение артефактов в Space и расширение протокола `megabrain.v1`

- **Space API (`packages/contracts/src/space.ts`, `packages/space/src/server.ts`):**
  - `SaveArtifactRequest.content` расширяется с `10_000_000` до `10_485_760` (10 MiB), а Fastify `bodyLimit` в `buildSpaceServer` — с 12 MiB до 16 MiB (запас на JSON-экранирование однофайлового HTML размером до 10 МБ).
  - `page.snapshot@1` вызывает `POST /v1/artifacts` дважды от имени `page-builder`, сохраняя оба файла рядом в одной папке запуска `artifacts/page-builder/{runId}/` (чтобы `SpaceFilesPage` клиента мог обнаружить отчёт даже вне контекста `tool.finished`):
    1. `{slug}.html` (`mediaType: "text/html"`, `title`, `sources`) → `artifacts/page-builder/{runId}/{slug}.html`;
    2. `{slug}.report.json` (`mediaType: "application/json"`) → `artifacts/page-builder/{runId}/{slug}.report.json` со строго структурированными верхнеуровневыми секциями:
       - `manifest`: `{ buildHash, sha256, electron, chromium, iterations, status, kind, skillsUsed, planPath? }`;
       - `build`: `{ durationMs, bytes, typeErrors, warnings }`;
       - `checks`: сводка и результаты по экранам и `media=print`;
       - `behave`: результаты интерактивных сценариев (или `null`/`skipped` для чисто статического отчёта);
       - `visual`: оценки по 8 критериям, `overall`, `minScore`, `pass`, kind-проверки, замечания и `model`.
- **Протокол `megabrain.v1` (`packages/contracts/src/protocol.ts`):**
  - Новое **долговечное** событие `PageProgress` в `StreamEvent` и `ServerMessage` — публикуется в родительский Redis Stream (`RedisStreamPort.publish(parentStreamKey, ...)`), получает монотонный `cursor`, воспроизводится при `stream.resume { cursor }` / `space.subscribe { cursor }` и дедуплицируется клиентом по курсору:
    ```ts
    export const PageThumbnail = z.union([
      SpacePath.refine((p) => p.startsWith("artifacts/"), "thumbnail path must be inside artifacts/"),
      z.string().max(700_000).regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/),
    ]); // не более 512 КБ бинарных данных; SVG и http(s):// запрещены

    export const PageProgress = z.object({
      type: z.literal("page.progress"),
      ...streamed,
      spaceId: id.optional(),
      threadId: id.optional(),
      author: AuthorAttribution.optional(),
      runId: id,        // child page-builder runId
      parentRunId: id,
      phase: z.enum(["analyze", "plan", "generate", "behavior", "check", "visual", "snapshot", "done", "failed"]),
      iteration: z.number().int().nonnegative(),
      maxIterations: z.number().int().min(1).max(8),
      message: z.string().max(500).optional(),
      checks: z.object({ errors: z.number().int().nonnegative(), warnings: z.number().int().nonnegative() }).optional(),
      review: z.object({ overall: z.number().min(0).max(5), pass: z.boolean() }).optional(),
      thumbnail: PageThumbnail.optional(),
    });
    ```
  - Расширение `ToolFinished.artifact` опциональным полем:
    ```ts
    page: z.object({
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      status: z.enum(["passed", "passed_with_warnings", "best_effort"]),
      electron: z.string().min(1).max(40),
      reportPath: z.string().max(1024).optional(),
      kind: z.string().max(100).optional(),
    }).optional()
    ```
  - В `agent-workflow.ts` (`processCall` и `artifactOf`) добавляется обработка результата `routeTool(call.tool)?.name === "page.create"` (наряду с `space.save_artifact`) для заполнения `tool.finished.artifact` и `tool.called.artifactPath` в `mb.agent.events`.

### 7. Платформенный пакет скиллов (`@megabrain/page-skills`) и дизайн-система Page Kit

- **Структура `packages/page-skills/`:**
  - `THIRD_PARTY_NOTICES` — полный текст MIT-лицензии `f-labs-io/agent-html-skills` (Fiverr Labs, 2026).
  - `blocks/foundation.md` — единый источник общего блока фундамента (React + Tailwind + Page Kit, автономный single-file HTML, запрет внешних URL/CDN/Google Fonts, запрет `localStorage` и `dangerouslySetInnerHTML`, гигиена секретов с `<REDACTED:KIND>`, `<time datetime>`, WCAG AA, print CSS).
  - `skills/{page-report,page-presentation,page-analytics,page-diagrams,page-timeline,page-comparison,page-spec}/SKILL.md` — 7 адаптированных скиллов со вставленным между `<!-- block:foundation -->` … `<!-- /block:foundation -->` блоком фундамента и полностью вырезанными Claude-Code-механизмами.
  - `instructions/page-builder.md` — системные инструкции `page-builder` с протоколом 6 фаз, правилами выбора скилла по `kind`, справочником Page Kit и политикой исправлений при `iteration < maxIterations`.
  - `scripts/sync-skills.mjs` — режим `--write` (синхронизация блоков и версий) и `--check` (CI-валидация отсутствия дрифта, длины описаний ≤ 1000 символов под лимит `AgentSpec.skills[].description`, и чёрный список запрещённых подстрок Claude Code / CDN / `localStorage`).
- **Page Kit (`packages/page-sandbox/template/src/kit/`):**
  - 17 типизированных React-компонентов: `Report`, `Section` (`scroll-margin-top`), `StickyTOC`, `Callout`, `SlideDeck`/`Slide` (16:9, клавиатура `←`/`→`/`Space`/`f`/`n`/`Esc`, `@media print` 1 слайд/страница), `Dashboard`, `KpiCard`, `Chart` (Apache ECharts с жёстким `{ renderer: "svg" }` и авторесайзом), `DataTable`/`FilterBar` (встроенный индикатор усечения «Показано N из M»), `StatusPill` (цвет + текст/форма), `Legend`, `Footer` (`<time datetime>`), `DiagramNode` (поддержка `<foreignObject>` и расчёта ширины под текст), `Timeline` (горизонтальная ось + вертикальный коллапс `< 700px`), `WeightedMatrix` (локальные ползунки весов с автонормализацией до 1.0 и пересортировкой), `CodeBlock` (подсветка на этапе сборки без runtime-запросов), `ProgressBar` (строго блочный элемент).

## Risks / Trade-offs

- **[Таймаут хода родительского агента при 5 итерациях генерации]** → `TOOL_ACTIVITY_OVERRIDES["page.create"]` задаёт 15 мин с heartbeat 30 с; в инструкциях и фикстурах `harness` фиксируется достаточный `limits.timeout` (≥ 15m), а пользователю непрерывно приходят события `page.progress`.
- **[Рассинхронизация версии Electron между песочницей и `megabrain-client`]** → Жёсткая фиксация `"electron": "45.7.0"` в `packages/page-sandbox/package.json`, проверка в CI и передача `electron` в `tool.finished.artifact.page` и `.report.json`.
- **[Потребление RAM и холодный старт gVisor-контейнеров (2 ГБ/сессия)]** → Сериализация запросов внутри сессии, ограничение `MB_SANDBOX_MAX_CONCURRENT` в воркере `tools-sandbox`, обязательное уничтожение контейнера в `finally`; пул тёплых песочниц и автоскейлинг вынесены в этап 2+.
- **[Размер однофайлового HTML при включении ECharts и шрифтов]** → Подключение только используемых модулей ECharts (tree-shaking) + SVG-рендерер, subset Inter woff2 (Cyrillic + Latin), жёсткий порог `BUNDLE_TOO_LARGE` 10 МБ и автотест бюджета размера бандла на эталонной странице.
- **[Попытки обхода файловой песочницы через Vite-импорты или обхода VLM-шлюза]** → `sandbox-import-guard` Rollup-плагин, восстановление `PROTECTED` и `src/kit/` перед каждой сборкой, изоляция gVisor + `--read-only`; запись вердикта `review` только доверенным воркером `tools-llm`.
- **[Различие трактовки `narrowToParent` в реальном `megabrain-cortex`]** → Контракт авторизации системного агента `page-builder` по наличию `page.create@1` у родителя явно документируется в `docs/contracts/cortex.md` и проверяется контрактными тестами `@megabrain/cortex-stub` до сквозной интеграции.
- **[Ложные срабатывания эвристик или недоступность VLM]** → Компоненты Page Kit соблюдают все правила по умолчанию; при временных сбоях VLM действуют повторы очереди `llm` и fallback по списку `selectVisionModelRefs`, при исчерпании итераций доступен явный путь `force: true` → `best_effort`.

## Migration Plan

1. **Контракты и Space:** обновить `@megabrain/contracts` (аддитивные поля `PageProgress`, `ToolFinished.artifact.page`, `ToolRegistration.systemOnly`, очередь `sandbox`, `AuthorizeRunRequest.{clientFacing,dataSources}`, `CapabilityTokenClaims.{can_run_agents,space_access}`, `AvailableAgents.{origin,kind}`, лимит `SaveArtifactRequest`) и `@megabrain/space` (`bodyLimit` 16 MiB). Миграции БД не требуются.
2. **Образ песочницы (air-gap):** собрать двухстадийный образ `@megabrain/page-sandbox` в зоне сборки (проверить сборку шаблона с Page Kit на этапе `docker build`), перенести образ и `runsc` в закрытый контур.
3. **Воркеры и workflow:** выкатить воркер `tools-sandbox` (с `MB_SANDBOX_*`), затем обновить `farm`/`harness` (с `patched("page-delegated-child")`) и `tools-system`/`tools-llm`.
4. **Cortex и скиллы:** зарегистрировать инструменты `page.*` (`POST /internal/v1/tools`), загрузить инструкции `page-builder` и 7 скиллов из `@megabrain/page-skills` в S3 и опубликовать спеку `page-builder` (в dev-стенде — через `@megabrain/cortex-stub`).
5. **Откат:** отключение агента `page-builder` (`agent.stopped`) мгновенно прекращает новые и активные генерации без влияния на остальную платформу и уже сохранённые HTML-артефакты.

## Open Questions

- Политика срока хранения промежуточных скриншотов в S3 (`blob://page-sessions/{runId}/...`): по умолчанию предлагается S3 lifecycle rule на 7 дней (не влияет на спеки и может настраиваться при развёртывании).
