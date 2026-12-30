import type { ModelRequest, ModelResponse, ModelTool } from "./port.js";
import { z } from "zod";
import { PageEdit } from "../tools/builtin/page-edits.js";

// Model-facing operations on the existing, system-only page.write_files capability.
// Keep a single permission check, sandbox queue and serialized draft writer.
const write = "page.write_files@1";
const operations: ModelTool[] = [
  {
    key: "page.inspect@1",
    description: "Состав черновика, версия revision, статус проверок, следующий шаг. До 40 путей с offset.",
    inputSchema: z.toJSONSchema(z.object({ offset: z.number().int().nonnegative().optional() })),
  },
  {
    key: "page.search@1",
    description: "Точный поиск текста в исходниках проекта. Возвращает revision, путь, строку и контекст до 12 совпадений.",
    inputSchema: z.toJSONSchema(z.object({ text: z.string().min(1).max(256), path: z.string().optional() })),
  },
  {
    key: "page.patch@1",
    description: "Точечные правки одной версии. Передай revision из inspect или search и уникальные фрагменты before.",
    inputSchema: z.toJSONSchema(z.object({ revision: z.string().length(64), edits: z.array(PageEdit).min(1).max(32) })),
  },
];

export function projectTools(req: ModelRequest): ModelRequest {
  if (!req.tools.some((t) => t.key === write)) return req;
  return {
    ...req,
    tools: [...req.tools, ...operations],
    system:
      (req.system ?? "") +
      "\nПри доработке используй page.inspect, затем page.search и page.patch. Не угадывай пути. Новый модуль создай через page.write_files. После изменения повтори сборку и проверки.",
  };
}

export function routeProjectTools(response: ModelResponse): ModelResponse {
  return {
    ...response,
    toolCalls: response.toolCalls.map((call) => {
      const op = operations.find((t) => t.key === call.tool);
      if (!op) return call;
      const field = op.key.split(".")[1]!.split("@")[0]!;
      return { ...call, tool: write, input: { [field]: call.input } };
    }),
  };
}
