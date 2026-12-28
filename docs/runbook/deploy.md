# Выкат новой версии воркеров и вывод старой

Процедура для воркеров workflow megabrain-core (design, решение 13). Проверена на стенде: интеграционный тест `packages/worker/src/rollout.int.test.ts` проходит её шаги на настоящем Temporal 1.32.2.
Перед включением фоновых поручений проверьте [миграцию Cortex, подключения и отдельную очередь activities](recurring-tasks.md).


## Как устроены версии

- Два развёртывания (Worker Deployment): `megabrain-harness` (очередь `harness`) и `megabrain-farm` (очередь `farm`). Они раздельны, чтобы запуск агента фермы не унаследовал версию закреплённого harness'а.
- Версия — Build ID, в CI это хэш коммита (`MB_BUILD_ID`).
- Все workflow закреплены за версией (`PINNED`). Идущий workflow исполняется на своей версии до конца отрезка исполнения.
- Долгоживущие workflow (harness, наблюдения) переходят на новую версию в точке Continue-As-New, когда видят признак `targetWorkerDeploymentVersionChanged`. Признак обновляется только при исполнении шага, поэтому спящий workflow нужно разбудить.
- Запуски агентов фермы короткие: старая версия освобождается сама, когда они завершатся.

## Требования

- Выкат blue-green или «радужный»: старые воркеры продолжают работать рядом с новыми. Rolling-обновление (замена старых воркеров новыми) с версионированием несовместимо: закреплённые workflow останутся без воркеров.
- На каждой версии, за которой ещё закреплены workflow, держать не меньше двух воркеров.
- Перед выкатом — зелёный CI, включая проверку воспроизведения сохранённых историй (`packages/workflows/test-histories/`).

## Шаги

Команды выполняются из `packages/worker` после `pnpm build`, с `MB_TENANT` и `TEMPORAL_ADDRESS` в окружении. `OLD` и `NEW` — Build ID старой и новой версии.

1. **Поднять воркеры новой версии** рядом со старыми для каждого развёртывания: `MB_ROLES=harness MB_BUILD_ID=$NEW node dist/main.js` и то же для `farm`. Процессы очередей инструментов (`MB_ROLES=tools`) версий не имеют и обновляются обычной заменой.
2. **Сделать новую версию текущей** — новые workflow стартуют на ней:
   ```bash
   pnpm rollout current megabrain-farm $NEW
   pnpm rollout current megabrain-harness $NEW
   ```
3. **Посмотреть, что осталось на старой версии:**
   ```bash
   pnpm rollout status megabrain-harness $OLD
   ```
4. **Вывести старую версию harness'ов и наблюдений** — пакетный будильник и ожидание, пока на ней не останется идущих workflow:
   ```bash
   pnpm rollout drain megabrain-harness $OLD
   ```
   Каждый разбуженный workflow делает Continue-As-New и продолжает на новой версии с тем же состоянием (диалог, ожидающие согласования, одобрения `once`). Срок ожидания — `MB_DRAIN_TIMEOUT_MS`, по умолчанию 10 минут.
5. **Дождаться фермы:** `pnpm rollout status megabrain-farm $OLD` до нуля. Будить не нужно: запуски завершатся сами.
6. **Остановить воркеры старой версии**, когда в обоих развёртываниях на ней 0 идущих workflow.

## Процессы и переменные окружения

Точка входа одна — `node packages/worker/dist/main.js`; что исполняет процесс, задаёт `MB_ROLES` (через запятую, по умолчанию все три):

- `harness` — workflow harness'ов и наблюдений, развёртывание `megabrain-harness`;
- `farm` — workflow запусков агентов фермы, развёртывание `megabrain-farm`;
- `tools` — очереди activity (`tools-llm`, `tools-mcp`, `tools-web-fetch`, `tools-docs`, `tools-space`, `tools-device`, `tools-notify`, `tools-system`, `tools-sandbox`), ретранслятор `mb.agent.events` и потребитель `mb.cortex.events`;
- `sandbox` — выделенный процесс только для очереди `tools-sandbox` (для горизонтального масштабирования изолированных сессий `@megabrain/page-sandbox` на узлах с gVisor `runsc-sandbox`).

| Переменная | Обязательна | Что задаёт |
|---|---|---|
| `MB_TENANT` | да | Namespace Temporal — клиент установки |
| `MB_BUILD_ID` | да | Версия кода (хэш коммита) |
| `TEMPORAL_ADDRESS` | нет | Адрес Temporal, по умолчанию `127.0.0.1:7233` |
| `MB_REDIS_URL` | да | Redis: потоки диалога, присутствие, кэш токенов, исходящая очередь событий |
| `MB_CORTEX_URL`, `MB_CORTEX_TOKEN` | да | Внутренний API cortex и технический токен ядра |
| `MB_S3_ENDPOINT`, `MB_S3_BUCKET`, `MB_S3_ACCESS_KEY`, `MB_S3_SECRET_KEY` | да (кроме бакета) | Объектное хранилище: спеки, транскрипты, большие результаты |
| `MB_VAULT_ADDR`, `MB_VAULT_TOKEN` | да | Хранилище секретов подключений |
| `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL` | для `tools` | Модель; без ключа процесс `tools` не стартует |
| `MB_EGRESS_PROXY` | нет | Egress-прокси для `web.fetch` и проверок наблюдений |
| `MB_MCP_CONNECTIONS` | нет | MCP-подключения, которые обслуживает процесс |
| `MB_SPACE_URL`, `MB_TECHNICAL_TOKEN` | нет | Space-сервис; без него инструменты пространства недоступны |
| `MB_MAX_CACHED_WORKFLOWS` | нет | Предел кэша workflow воркера (по умолчанию 1000, ~1 МБ на workflow); спящие сверх предела вытесняются и восстанавливаются повтором истории |
| `MB_KAFKA_BROKERS` | нет | Redpanda; без неё события `mb.agent.events` копятся в Redis, события cortex не принимаются |
| `MB_SMTP_HOST`, `MB_SMTP_PORT`, `MB_SMTP_FROM`, `MB_SMTP_SECURE`, `MB_SMTP_USER`, `MB_SMTP_PASS` | нет | SMTP клиента для уведомлений по e-mail |
| `MB_WHATSAPP_PHONE_ID`, `MB_WHATSAPP_TOKEN_REF`, `MB_WHATSAPP_TEMPLATE`, `MB_WHATSAPP_CODE_TEMPLATE`, `MB_WHATSAPP_LANG` | нет | WhatsApp Business Platform: номер, ссылка на токен в хранилище секретов, утверждённые шаблоны уведомления и кода подтверждения номера (категория «аутентификация», по умолчанию `megabrain_verification_code`) |
| `MB_SANDBOX_MODE` | нет | Режим песочницы `tools-sandbox`: `process` (локальный headless Electron `45.7.0`, по умолчанию) или `container` (air-gap контейнер gVisor `--network none`, `--read-only`) |
| `MB_SANDBOX_MAX_CONCURRENT` | нет | Максимальное число одновременных сессий песочницы на воркер (по умолчанию `4`) |
| `MB_SANDBOX_IMAGE`, `MB_SANDBOX_RUNTIME`, `MB_SANDBOX_RUN_SCRIPT` | для `container` | Образ `@megabrain/page-sandbox`, рантайм gVisor (`runsc-sandbox`) и путь к `deploy/run-sandbox.sh` |
| `MB_SANDBOX_DIR` | нет | Переопределение каталога `packages/page-sandbox` для режима `process` |

## Откат

Если новая версия ведёт себя плохо, сделать старую версию снова текущей (`pnpm rollout current ... $OLD`). Workflow, уже перешедшие на новую версию, останутся на ней; их можно перевести обратно тем же будильником после того, как старая версия станет текущей. Новый код обязан принимать состояние предыдущей версии и наоборот: формат состояния версионируется (`format` в аргументах Continue-As-New).

## Что проверяет тест на стенде

1. Workflow стартует на `v1` и получает ожидающий элемент — аналог нерешённого согласования.
2. Текущей становится `v2`; спящий workflow остаётся на `v1`.
3. Будильник: workflow делает Continue-As-New и продолжает на `v2`, ожидающий элемент сохранён.
4. На `v1` не осталось идущих workflow.
