# Локальный стенд

Все внешние сервисы megabrain-core одной командой (задача 1.2).

```bash
pnpm stand:up      # поднять и проверить
pnpm stand:check   # проверить состояние
pnpm stand:down    # остановить, данные сохраняются
pnpm stand:reset   # остановить и удалить данные
```

| Сервис | Адрес на хосте | Назначение |
|---|---|---|
| Temporal 1.32 | `127.0.0.1:7233`, UI — `http://127.0.0.1:8233` | Workflow; namespace — клиент установки (`MB_TENANT`) |
| Postgres 17 | `127.0.0.1:15432` | Базы `temporal`, `temporal_visibility` (Advanced Visibility) и `megabrain` |
| Redis 8 | `127.0.0.1:16379` | Поток в клиент, присутствие устройств, записи моста |
| Redpanda | `127.0.0.1:19092` | Топики `mb.agent.events`, `mb.cortex.events` |
| SeaweedFS (S3) | `http://127.0.0.1:18333` | Бакет `megabrain` с версионированием |
| OpenBao | `http://127.0.0.1:18200` | Хранилище секретов (совместимо с API Vault), режим dev |
| Mailpit | SMTP `127.0.0.1:11025`, веб и API `http://127.0.0.1:18025` | Перехват писем адаптера e-mail |

Порты, версии образов и учётные данные стенда — в `.env` (создаётся из `.env.example` при первом запуске). Порты смещены, чтобы не конфликтовать с локальными сервисами.

Почему эти компоненты:

- **SeaweedFS** вместо MinIO: MinIO больше не публикует образы сервера; SeaweedFS распространяется под Apache 2.0 и поддерживает версионирование S3.
- **OpenBao** вместо HashiCorp Vault: тот же API, лицензия MPL 2.0 подходит для поставки on-prem.
- **Postgres для видимости Temporal**: начиная с Postgres 12 он даёт Advanced Visibility без Elasticsearch.

## Подключение «База данных» (MCP Toolbox for Databases)

Профиль `connectors`: `docker compose --profile connectors up -d demo-db db-toolbox`.

- `demo-db` — Postgres с демо-ERP (`demo-db/10-erp.sql`): товары, склады и остатки, клиенты, заказы.
  Роли из `demo-db/20-roles.sh`: `erp_reader` (транзакции только на чтение), `erp_writer` (создание заказов).
- `db-toolbox` — [googleapis/mcp-toolbox](https://github.com/googleapis/mcp-toolbox) `${TOOLBOX_VERSION}`, MCP (streamable HTTP)
  на `http://127.0.0.1:${DB_TOOLBOX_PORT}/mcp`, набор `erp` — `/mcp/erp`. Конфигурация — папка `toolbox/conf.d`
  (`00-demo.yaml` — демо-базы), перечитывается на лету, перезапуск не нужен.
- В cortex — подключения `mcp:erp`, `mcp:hr`, `mcp:sales`: чтение — класс `read`, `create_order` — `irreversible`
  (всегда через согласование).

Своя база — мастер в консоли cortex: «Базы данных» → «+ База данных» (движок → адрес и учётка → название и режим →
проверка). Cortex кладёт пароль в vault, пишет `toolbox/conf.d/cortex-<id>.yaml` (в git не попадает), ждёт, пока toolbox
поднимет набор, и создаёт подключение с классами риска. Для этого в `.env` cortex: `CORTEX_TOOLBOX_URL=http://127.0.0.1:${DB_TOOLBOX_PORT}`
и `CORTEX_TOOLBOX_CONFIG_DIR=<путь к toolbox/conf.d>`. Адрес базы — как его видит контейнер toolbox: базы стенда по имени
сервиса (`demo-db`), базы на самой машине — `host.docker.internal`.
