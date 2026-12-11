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
| `POST /files` | Запись/удаление файлов в `src/`, `reset: true`, настройка `maxIterations` (1..8, по умолчанию 5) |
| `POST /build` | Однофайловая сборка Vite + `tsc --noEmit`, контроль `MAX_ITERATIONS_EXCEEDED` (409) и `BUNDLE_TOO_LARGE` (> 10 МБ) |
| `POST /check` | Статические проверки (`doc-shell`, `net-none`, `secrets-grep`, `no-dangerous-html`, `no-local-storage`) + рендер в Electron (`375×812`, `699×900`, `768×1024`, `1440×900`; `1920×1080` + `375×812` для презентаций) + `media=print` + tab-walk `focus-visible` + `axe-core` WCAG 2 A/AA (`critical` + `serious` `color-contrast`) + чистые и размеченные скриншоты |
| `POST /behave` | Интерактивные сценарии (до 12 сценариев, до 30 шагов, ≤ 5 с/шаг, ≤ 45 с всего), свежий `AgentPreview` на каждый сценарий, `click`/`hover`/`type`/`select`/`press`/`scroll`/`resize`/`wait`/`assert`, повторные проверки на `checkpoint: true` и финальном состоянии |
| `POST /gate/review` | Доверенный внутренний маршрут записи вердикта VLM-ревью (`Authorization: Bearer <SANDBOX_REVIEW_TOKEN>`) |
| `POST /snapshot` | Жёсткий шлюз по `buildHash`: требует `check`, `review` (`overall >= 4`, `minScore >= 3`, `kindChecksPassed`) и `behave` (если `interactiveControls > 0` или `kind ∈ {presentation, dashboard, comparison}`); иначе HTTP 409 `GATE_NOT_MET`, обход только через `force: true` (`best_effort`) |

## Команды

```bash
pnpm --filter @megabrain/page-sandbox build          # сборка TypeScript сервиса
pnpm --filter @megabrain/page-sandbox run build:template # сборка однофайлового шаблона Page Kit
pnpm test -- packages/page-sandbox                   # модульные тесты статики и шлюзов
pnpm test:int -- packages/page-sandbox               # интеграционные и регрессионные тесты в Electron 45.7.0
```
