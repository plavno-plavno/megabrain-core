# Локальный запуск meridian0 с десктоп-клиентом

Инструкция рассчитана на настроенный стенд с Node.js 24, установленными зависимостями и заполненными файлами `.env` и `.env.local`. Каталоги репозиториев сохранили прежние имена. Из корня meridian0-core запустите инфраструктуру и соберите пакеты.

```bash
COMPOSE_PROFILES=connectors,context-db pnpm stand:up
pnpm build
docker compose -f infra/stand/compose.yaml --profile cortex up -d --build cortex-admin
```

Для входа в [консоль](http://localhost:3200) в файле `../megabrain-cortex/.env` задайте `CORTEX_ADMIN_REDIRECT_URI=http://localhost:3200/auth/callback`. Если включён Active Directory, дополнительно запустите `docker compose -f infra/stand/compose.yaml --profile directory up -d directory`. OpenBao на стенде работает в режиме разработки и теряет секреты при перезапуске. Проверьте ключ модели и пароль чтения каталога в настройках Cortex.

## Запуск приложений

Выполните команды в отдельных терминалах из корня meridian0-core.

1. Запустите API Cortex и дождитесь ответа [Swagger](http://127.0.0.1:3100/docs).

   ```bash
   cd ../megabrain-cortex
   npm run build && npm run migration:run && npm run start:prod
   ```

2. Запустите шлюз, Space и воркеры командой `infra/stand/scripts/dev-stack.sh`. Скрипт обновляет токены служебных учётных записей стенда. При успешном запуске в журнале появятся адрес шлюза `ws://127.0.0.1:18443/v1/connect` и адрес Cortex `http://127.0.0.1:3100`.
3. Запустите Electron командой `../megabrain-client/scripts/stand.sh`. Скрипт собирает изменённые исходники и использует сохранённый профиль стенда.

## Проверка без клиента

Скрипт входит в Cortex, регистрирует тестовое устройство и отправляет модели сообщение. Задайте `MB_SMOKE_EMAIL` и `MB_SMOKE_PASSWORD` в окружении.

```bash
cd packages/worker
node --experimental-strip-types scripts/dev-smoke.ts
```

Для локальной отладки генерации страниц (`page-builder`) воркер поднимает очередь `tools-sandbox` в режиме `MB_SANDBOX_MODE=process` (используется установленный `packages/page-sandbox` с headless Electron `45.7.0`, `--no-sandbox --ozone-platform=headless`); для проверки в air-gap контейнере задайте `MB_SANDBOX_MODE=container` и `MB_SANDBOX_RUNTIME=runsc-sandbox`.
