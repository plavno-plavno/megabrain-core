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
