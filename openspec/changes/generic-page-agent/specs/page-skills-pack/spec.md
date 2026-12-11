# Spec Delta

## Purpose

Пакет платформенных скиллов генерации страниц (`@megabrain/page-skills`), адаптированный из `f-labs-io/agent-html-skills` с единым блоком фундамента и контролем дрифта, а также встроенная дизайн-система компонентов Page Kit для автономных HTML-страниц.

## ADDED Requirements

### Requirement: Семь адаптированных платформенных скиллов генерации страниц
Платформа SHALL поставлять 7 скиллов для `page-builder` (`page-report`, `page-presentation`, `page-analytics`, `page-diagrams`, `page-timeline`, `page-comparison`, `page-spec`), адаптированных из `f-labs-io/agent-html-skills` под React + Tailwind + Page Kit + однофайловый HTML и загружаемых по требованию через `skill.load` (концепт 5.2, 6.3, 11.5.1 (новый)).

#### Scenario: Загрузка скилла по имени через `skill.load`
- **WHEN** в спеке `page-builder` перечислен индекс из 7 скиллов и на фазе `analyze` агент вызывает `skill.load { name: "page-analytics" }`
- **THEN** в контекст модели загружается полный текст `page-analytics` с рекомендациями по дашбордам, ECharts SVG, усечению данных и блоком фундамента

#### Scenario: Соответствие вида страницы и платформенного скилла
- **WHEN** запрос `page.create@1` указывает `kind` из набора `report`, `presentation`, `dashboard`, `diagram`, `timeline`, `comparison`, `spec`
- **THEN** агент выбирает соответствующий скилл (`page-report`, `page-presentation`, `page-analytics`, `page-diagrams`, `page-timeline`, `page-comparison`, `page-spec`), а для `comparison` реализует только локальный пересчёт и нормализацию весов без обратной отправки

### Requirement: Полное удаление Claude-Code-специфичных и сетевых механизмов
Тексты платформенных скиллов MUST NOT содержать ссылок или инструкций на `Pre-flight`, `html-skills-listen`/`stop`, `Monitor`, `AskUserQuestion`, `Publish to Claude.ai`, `$TMPDIR`, локальный HTTP-приёмник, буфер обмена fallback, внешние CDN/Google Fonts или `localStorage` (концепт 11.5.1 (новый); ARCHITECTURE.md §1, §5).

#### Scenario: Автоматическая проверка текстов скиллов на запрещённые механизмы
- **WHEN** запускается проверка целостности пакета `@megabrain/page-skills`
- **THEN** все 7 скиллов и блок фундамента не содержат ни одного запрещённого маркера Claude Code, внешних URL шрифтов/CDN или инструкций использования `localStorage`

### Requirement: Единый блок фундамента, контроль дрифта и атрибуция MIT
Общий блок фундамента всех 7 скиллов SHALL поддерживаться из единого источника между маркерами `<!-- block:foundation -->` … `<!-- /block:foundation -->` с автоматической проверкой дрифта в CI, а в репозитории MUST присутствовать `THIRD_PARTY_NOTICES` с лицензией MIT и атрибуцией `f-labs-io/agent-html-skills` (Fiverr Labs) (концепт 11.5.1 (новый)).

#### Scenario: Синхронизированные блоки проходят проверку CI
- **WHEN** запускается скрипт проверки дрифта (`--check`) после синхронизации из единого шаблона `foundation.md`
- **THEN** проверка завершается с кодом 0, подтверждая идентичность блока `foundation`, корректность метаданных и длину описаний всех 7 скиллов

#### Scenario: Обнаружение расхождения в одном из скиллов
- **WHEN** блок `<!-- block:foundation -->` в одном скилле изменён вручную без обновления общего шаблона
- **THEN** скрипт проверки дрифта завершается с ненулевым кодом и указывает файл с расхождением

#### Scenario: Лицензионная атрибуция исходного пакета
- **WHEN** проверяется комплект поставки `@megabrain/page-skills`
- **THEN** файл `THIRD_PARTY_NOTICES` содержит текст лицензии MIT и указание авторства `f-labs-io/agent-html-skills` (Fiverr Labs)

### Requirement: Встроенная дизайн-система Page Kit
Шаблон песочницы SHALL предоставлять встроенную библиотеку компонентов Page Kit (`Report`, `Section`, `StickyTOC`, `Callout`, `SlideDeck`/`Slide`, `Dashboard`, `KpiCard`, `Chart` на Apache ECharts SVG, `DataTable`/`FilterBar`, `StatusPill`, `Legend`, `Footer`, `DiagramNode`, `Timeline`, `WeightedMatrix`, `CodeBlock` с подсветкой на этапе сборки, `ProgressBar`) с дизайн-токенами, поддержкой печати и кириллицы без внешних ресурсов (концепт 11.5.1 (новый); ARCHITECTURE.md §3.1, §3.5).

#### Scenario: Сборка страницы на всех компонентах Page Kit в режиме air-gap
- **WHEN** тестовая страница импортирует все 17 компонентов Page Kit и собирается в песочнице без сети
- **THEN** сборка проходит без ошибок TypeScript и Vite, графики `Chart` рендерятся через векторный SVG-рендерер ECharts, а `CodeBlock` не подгружает грамматики из сети

#### Scenario: Безопасность и доступность компонентов Page Kit
- **WHEN** проверяется собранная страница на компонентах Page Kit через `page.check@1`
- **THEN** компоненты не используют `dangerouslySetInnerHTML` для динамических данных и не обращаются к `localStorage`, `Footer` выводит `<time datetime>`, `StatusPill` дублирует цвет текстом или формой, `Section` задаёт `scroll-margin-top` под sticky-шапку, а `ProgressBar` рендерится как блочный элемент
