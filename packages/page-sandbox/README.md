# `@megabrain/page-sandbox`

Изолированная air-gap песочница сборки, поведенческого тестирования (`POST /behave`), детерминированных проверок (`POST /check`) и жёстких шлюзов публикации (`POST /snapshot`) однофайловых HTML-страниц (`≤ 10 МБ`) на закреплённой версии **Electron `45.7.0`** (синхронизирована с `megabrain-client`).

## Архитектура и изоляция

- **Запечённый стек:** React 19, Tailwind CSS 4, Apache ECharts (`{ renderer: "svg" }`), subset Inter Variable woff2 (Latin + Cyrillic), `axe-core` WCAG 2 A/AA, `vite-plugin-singlefile`, 17 компонентов Page Kit (`template/src/kit/`).
- **Защита шаблона и импортов:**
  - `POST /files` принимает только белый список путей под `src/` (запрещены `..`, симлинки, `src/main.tsx`, `src/kit/*`).
  - Перед каждой сборкой `POST /build` восстанавливаются `index.html`, `vite.config.ts`, `tsconfig.json`, `src/main.tsx` и весь `src/kit/`.
  - Rollup-плагин `sandbox-import-guard` блокирует импорты вне `src/`, внешние URL, `node:*`, `@fs`, `?raw`/`?url` и `import.meta.glob` вне `src/`.
- **Air-gap контейнер:** `Dockerfile` + `deploy/daemon.json` + `deploy/run-sandbox.sh` запускают песочницу под gVisor (`runsc-sandbox`) с `--network none`, `--read-only`, `--cap-drop ALL`, `no-new-privileges`, UID `10001`, `--cpus 2 --memory 2g --pids-limit 512`.

## HTTP API (Unix socket / internal TCP)

| Маршрут | Назначение |
|---|---|
| `GET /health` | Статус, `electron: "45.7.0"`, `chromium`, счётчик итераций и состояние шлюзов |
| `POST /files` | Запись/удаление файлов в `src/`, `reset: true`, настройка `maxIterations` (1..8, по умолчанию 8) |
| `POST /build` | Однофайловая сборка Vite + `tsc --noEmit`, контроль `MAX_ITERATIONS_EXCEEDED` (409) и `BUNDLE_TOO_LARGE` (> 10 МБ) |
| `POST /restore` | Восстановление исходников и HTML по `hash` последней сборки без ошибок TypeScript, прошедшей `/check`. Бюджет сохраняется, все проверки повторяются |
| `POST /check` | Статические проверки (`doc-shell`, `net-none`, `secrets-grep`, `no-dangerous-html`, `no-local-storage`) + рендер в Electron (`375×812`, `699×900`, `768×1024`, `1440×900`; `1920×1080` + `375×812` для презентаций) + `media=print` + tab-walk `focus-visible` + `axe-core` WCAG 2 A/AA (`critical` + `serious` `color-contrast`) + чистые и размеченные скриншоты |
| `POST /behave` | Для `click` и `hover` доступна `position: {x,y}` в CSS-пикселях от верхнего левого угла элемента. До 12 сценариев в чистых сессиях, до 30 шагов на сценарий, до 5 с на шаг и 45 с суммарно. Для интерактивной страницы хотя бы один сценарий должен содержать действие пользователя и проверку его эффекта через `assert`. |
| `POST /gate/review` | Доверенный воркер передаёт оценку текущей сборки с полями `decision`, `briefSatisfied`, `kindChecksPassed` и баллами. Требуется `Authorization: Bearer <SANDBOX_REVIEW_TOKEN>`. |
| `POST /snapshot` | Проверяет результаты по `buildHash`, затем заново открывает один `index.html` с политикой безопасности клиента при 832×900. Ошибки запуска, зависание или пустой экран блокируют публикацию и требуют новой сборки. |

## Когда HTML можно сохранить

Публикация требует успешной сборки без ошибок TypeScript, проверки стандартных экранов и оценки по исходному заданию. Для презентаций, дашбордов, сравнений и страниц с интерактивными элементами обязателен успешный `behave`. Ошибки дополнительных сценариев тоже блокируют публикацию.

Решение `accept` требует выполненного задания, соответствия типу страницы, среднего балла от 4 и оценки от 3 по каждому критерию. При `repair` публикация запрещена. Если осталась только доработка оформления (`refine`), на последней итерации допустим `force: true` с результатом `best_effort`. Требования к работоспособности, брифу, типу и минимальной оценке сохраняются.

Изменение исходников или новая попытка сборки сбрасывает предыдущие результаты. Повторные проверки требуют нового ревью. Отсутствие проверок возвращает `GATE_NOT_MET`, сбой повторного открытия возвращает `RUNTIME_ERROR`.

## Команды

```bash
pnpm --filter @megabrain/page-sandbox build          # сборка TypeScript сервиса
pnpm --filter @megabrain/page-sandbox run build:template # сборка однофайлового шаблона Page Kit
pnpm test -- packages/page-sandbox                   # модульные тесты статики и шлюзов
pnpm test:int -- packages/page-sandbox               # интеграционные и регрессионные тесты в Electron 45.7.0
```
