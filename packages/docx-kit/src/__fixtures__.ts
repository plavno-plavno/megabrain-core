import type { DocBlueprintInput } from "./schema.js";

// Valid 1x1 transparent PNG
export const TINY_PNG_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

export function sampleFullBlueprint(): DocBlueprintInput {
  return {
    version: 1,
    meta: {
      title: "Аналитическая записка Q4 2026",
      subtitle: "Сводка по закупкам и поставщикам",
      author: "Отдел аналитики",
      subject: "Закупки",
    },
    page: { size: "A4", orientation: "portrait", margins: "normal" },
    headerFooter: {
      headerText: "Конфиденциально — Внутренний отчёт",
      footerText: "ООО «Мегабрейн»",
      showPageNumbers: true,
      differentFirstPage: true,
    },
    theme: "corporate",
    blocks: [
      { id: "b_toc", type: "toc", title: "Содержание", maxLevel: 3 },
      { id: "b_h1", type: "heading", level: 1, runs: [{ text: "1. Исполнительное резюме" }] },
      {
        id: "b_p1",
        type: "paragraph",
        align: "justify",
        runs: [
          { text: "Ключевые показатели " },
          { text: "выросли на 18%", bold: true, highlight: "yellow" },
          { text: " — подробнее на " },
          { text: "портале", underline: true, link: "https://example.com/q4" },
          { text: " или пишите " },
          { text: "analytics@example.com", italic: true, link: "mailto:analytics@example.com" },
          { text: " (код " },
          { text: "KPI-2026", code: true },
          { text: ", " },
          { text: "устаревший план", strike: true },
          { text: ")." },
        ],
      },
      { id: "b_h2", type: "heading", level: 2, runs: [{ text: "1.1. Приоритеты" }] },
      {
        id: "b_ul",
        type: "bulletList",
        items: [{ runs: [{ text: "Оптимизация логистики" }] }, { runs: [{ text: "Снижение сроков поставки" }], level: 1 }],
      },
      {
        id: "b_ol",
        type: "orderedList",
        items: [{ runs: [{ text: "Провести аудит договоров" }] }, { runs: [{ text: "Утвердить бюджет" }] }],
      },
      {
        id: "b_tl",
        type: "taskList",
        items: [
          { checked: true, runs: [{ text: "Собрать данные Q3" }] },
          { checked: false, runs: [{ text: "Подписать спецификацию Q4" }] },
        ],
      },
      {
        id: "b_tbl",
        type: "table",
        caption: "Таблица 1. Основные поставщики",
        headerRow: true,
        columns: [
          { widthPct: 40, align: "left" },
          { widthPct: 30, align: "right" },
          { widthPct: 30, align: "center" },
        ],
        rows: [
          {
            cells: [{ runs: [{ text: "Поставщик" }] }, { runs: [{ text: "Объём, ₽" }] }, { runs: [{ text: "Статус" }] }],
          },
          {
            cells: [
              { runs: [{ text: "ООО «Ромашка»" }] },
              { runs: [{ text: "12 500 000" }], shading: "F0FDF4" },
              { runs: [{ text: "Активен" }] },
            ],
          },
          {
            cells: [
              { runs: [{ text: "Итого по категории" }], colSpan: 2, shading: "#EFF6FF" },
              { runs: [{ text: "100%" }] },
            ],
          },
        ],
      },
      {
        id: "b_callout",
        type: "callout",
        tone: "warning",
        title: "Внимание",
        runs: [{ text: "Срок действия рамочного договора истекает 31 декабря." }],
      },
      {
        id: "b_quote",
        type: "blockquote",
        runs: [{ text: "Качество данных определяет качество управленческих решений." }],
        attribution: "Руководитель закупок",
      },
      {
        id: "b_code",
        type: "codeBlock",
        language: "sql",
        code: "SELECT supplier, SUM(amount) FROM contracts GROUP BY supplier;",
      },
      {
        id: "b_img",
        type: "image",
        dataUri: TINY_PNG_URI,
        alt: "График динамики",
        caption: "Рис. 1. Динамика отгрузок",
        widthPct: 60,
      },
      { id: "b_hr", type: "horizontalRule" },
      { id: "b_pb", type: "pageBreak" },
      { id: "b_h3", type: "heading", level: 3, runs: [{ text: "Приложение А" }] },
      { id: "b_h4", type: "heading", level: 4, runs: [{ text: "Примечания" }] },
    ],
  };
}
