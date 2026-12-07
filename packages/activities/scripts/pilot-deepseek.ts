// Пилот 2.1: tool calling и стриминг DeepSeek через AI SDK (риск 2). Отчёт — docs/pilot/deepseek.md.
// Запуск: node --env-file=../../.env.local --experimental-strip-types scripts/pilot-deepseek.ts [модель]
import { createDeepSeek } from "@ai-sdk/deepseek";
import { generateText, jsonSchema, streamText, tool, type ToolSet } from "ai";

const apiKey = process.env.DEEPSEEK_API_KEY;
if (!apiKey) throw new Error("DEEPSEEK_API_KEY is required");
const deepseek = createDeepSeek({ apiKey, baseURL: `${process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com"}/v1` });
const modelId = process.argv[2] ?? "deepseek-flash";
const model = deepseek(modelId);

// Инструменты без execute: модель только просит вызов, как в нашем цикле (design, решение 2).
const tools: ToolSet = {
  "erp_stock_get": tool({
    description: "Остаток позиции на складе по артикулу",
    inputSchema: jsonSchema<{ sku: string; warehouse?: string }>({
      type: "object",
      properties: { sku: { type: "string" }, warehouse: { type: "string" } },
      required: ["sku"],
      additionalProperties: false,
    }),
  }),
  "web_fetch": tool({
    description: "Загрузить страницу по URL и вернуть текст",
    inputSchema: jsonSchema<{ url: string }>({
      type: "object",
      properties: { url: { type: "string", description: "Абсолютный URL" } },
      required: ["url"],
      additionalProperties: false,
    }),
  }),
  "fs_search": tool({
    description: "Искать файлы в открытой папке пользователя",
    inputSchema: jsonSchema<{ root: string; query: string; content?: boolean }>({
      type: "object",
      properties: { root: { type: "string" }, query: { type: "string" }, content: { type: "boolean" } },
      required: ["root", "query"],
      additionalProperties: false,
    }),
  }),
};

interface Case {
  prompt: string;
  expectTool: string | null;
  check?: (input: Record<string, unknown>) => boolean;
}
const cases: Case[] = [
  { prompt: "Сколько на складе позиции A-1001?", expectTool: "erp_stock_get", check: (i) => i.sku === "A-1001" },
  { prompt: "Проверь остаток артикула ZX-77 на складе Минск", expectTool: "erp_stock_get", check: (i) => i.sku === "ZX-77" },
  { prompt: "Сколько осталось B-200 и на каком складе?", expectTool: "erp_stock_get", check: (i) => i.sku === "B-200" },
  { prompt: "Открой https://example.com/prices и скажи, что там", expectTool: "web_fetch", check: (i) => i.url === "https://example.com/prices" },
  { prompt: "Что написано на странице https://example.org/news?", expectTool: "web_fetch", check: (i) => String(i.url).startsWith("https://example.org/news") },
  { prompt: "В папке root-1 найди все договоры с поставщиком Ромашка", expectTool: "fs_search", check: (i) => i.root === "root-1" },
  { prompt: "Найди в папке docs-2 файлы со словом 'счёт' внутри", expectTool: "fs_search", check: (i) => i.root === "docs-2" },
  { prompt: "Привет! Как дела?", expectTool: null },
  { prompt: "Сколько будет 17 умножить на 3?", expectTool: null },
  { prompt: "Остаток по артикулу Q-9 на складе Гомель, пожалуйста", expectTool: "erp_stock_get", check: (i) => i.sku === "Q-9" },
];

interface Row {
  n: number;
  mode: "generate" | "stream";
  prompt: string;
  expected: string | null;
  got: string | null;
  argsOk: boolean;
  ok: boolean;
  firstChunkMs: number | null;
  totalMs: number;
  error?: string;
}

const rows: Row[] = [];
let n = 0;
for (const mode of ["generate", "stream"] as const) {
  for (const c of cases) {
    n += 1;
    const t0 = performance.now();
    let firstChunkMs: number | null = null;
    try {
      let toolCalls: { toolName: string; input: unknown }[];
      if (mode === "generate") {
        const r = await generateText({ model, tools, prompt: c.prompt, maxRetries: 0 });
        toolCalls = r.toolCalls.map((t) => ({ toolName: t.toolName, input: t.input }));
      } else {
        const r = streamText({ model, tools, prompt: c.prompt, maxRetries: 0 });
        for await (const part of r.fullStream) {
          if (firstChunkMs === null && (part.type === "text-delta" || part.type === "tool-input-start" || part.type === "reasoning-delta")) {
            firstChunkMs = Math.round(performance.now() - t0);
          }
          if (part.type === "error") throw part.error;
        }
        toolCalls = (await r.toolCalls).map((t) => ({ toolName: t.toolName, input: t.input }));
      }
      const first = toolCalls[0];
      const got = first?.toolName ?? null;
      const argsOk = first ? (c.check ? c.check(first.input as Record<string, unknown>) : true) : c.expectTool === null;
      rows.push({ n, mode, prompt: c.prompt, expected: c.expectTool, got, argsOk, ok: got === c.expectTool && argsOk, firstChunkMs, totalMs: Math.round(performance.now() - t0) });
    } catch (e) {
      rows.push({ n, mode, prompt: c.prompt, expected: c.expectTool, got: null, argsOk: false, ok: false, firstChunkMs, totalMs: Math.round(performance.now() - t0), error: e instanceof Error ? e.message.slice(0, 200) : String(e) });
    }
    const r = rows[rows.length - 1] as Row;
    console.log(`${r.ok ? "OK  " : "FAIL"} #${r.n} ${r.mode} expected=${r.expected} got=${r.got} args=${r.argsOk} first=${r.firstChunkMs}ms total=${r.totalMs}ms ${r.error ?? ""}`);
  }
}
const ok = rows.filter((r) => r.ok).length;
console.log(`\nmodel ${modelId}: ${ok}/${rows.length} ok`);
console.log(JSON.stringify(rows));
