# Стек для ручной проверки с десктоп-клиентом

`packages/worker/scripts/dev-stack.ts` поднимает в одном процессе шлюз и исполняющий контур на стенде:

- шлюз `ws://127.0.0.1:18443/v1/connect` проверяет сессионные токены по ключам **настоящего** megabrain-cortex (`MB_CORTEX_URL`, по умолчанию `http://127.0.0.1:3100`);
- агенты, права и токены полномочий пока выдаёт заглушка cortex (внутренний API runtime в cortex ещё не готов, его группы 4–8); пользователи из `MB_DEV_USERS` (по умолчанию `user:1,user:2`) получают права пользователя `user:42` фикстуры заглушки;
- события cortex (`device.revoked` и др.) читаются из Redpanda стенда: отзыв устройства в cortex закрывает его соединение со шлюзом;
- модель — DeepSeek, ключ из `.env.local` (`DEEPSEEK_API_KEY`).

Порядок запуска:

1. Стенд: `pnpm stand:up`.
2. megabrain-cortex на `127.0.0.1:3100` с `CORTEX_KAFKA_BROKERS=127.0.0.1:19092` (см. README cortex).
3. `pnpm build`, затем из `packages/worker`:
   ```bash
   node --env-file=../../.env.local --experimental-strip-types scripts/dev-stack.ts
   ```
4. Проверка без клиента:
   ```bash
   MB_SMOKE_EMAIL=… MB_SMOKE_PASSWORD=… node --experimental-strip-types scripts/dev-smoke.ts
   ```
   Скрипт входит в cortex, регистрирует устройство, открывает соединение и ждёт ответа модели.
5. Десктоп-клиент: `MB_CORTEX_URL=http://127.0.0.1:3100 MB_GATEWAY_URL=ws://127.0.0.1:18443/v1/connect pnpm start` (megabrain-client).

Хранилище пространства (`fs.upload`) в стек не входит.

Для локальной отладки генерации страниц (`page-builder`) воркер поднимает очередь `tools-sandbox` в режиме `MB_SANDBOX_MODE=process` (используется установленный `packages/page-sandbox` с headless Electron `45.7.0`, `--no-sandbox --ozone-platform=headless`); для проверки в air-gap контейнере задайте `MB_SANDBOX_MODE=container` и `MB_SANDBOX_RUNTIME=runsc-sandbox`.
