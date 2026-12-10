/**
 * Классы инструментов и их очереди Temporal (спека `tool-execution`, «Исполнение в очереди своего класса»;
 * концепт 7.1, 12). Функция чистая: её используют и workflow (выбор очереди), и воркеры.
 */

export const TOOL_QUEUES = ["llm", "mcp", "web-fetch", "docs", "space", "system", "device", "notify"] as const;
export type ToolQueue = (typeof TOOL_QUEUES)[number];

/** Системные инструменты harness'а: работают с Temporal и сервисами платформы, а не с внешним миром. */
export const SYSTEM_TOOLS = ["skill.load", "list_agents", "run_agent", "create_watch", "list_watches", "cancel_watch", "image.analyze"] as const;
export type SystemToolName = (typeof SYSTEM_TOOLS)[number];

/** Локальные инструменты устройства этапа 1 — дублирует `LocalToolName` протокола. */
export const LOCAL_TOOLS = ["fs.list", "fs.stat", "fs.search", "fs.read", "fs.upload"] as const;

export type ToolSource = "registry" | "mcp" | "system" | "local";

export interface ToolRoute {
  readonly source: ToolSource;
  readonly queue: ToolQueue;
  /** Имя без версии: `web.fetch` для `web.fetch@1`. */
  readonly name: string;
}

const REGISTRY_QUEUES: Readonly<Record<string, ToolQueue>> = {
  "web.fetch": "web-fetch",
  "doc.parse": "docs",
  "space.read": "space",
  "space.save_artifact": "space",
  "space.delete": "space",
};

/** Очередь и источник инструмента по его ключу; `undefined` — неизвестный инструмент. */
export function routeTool(key: string): ToolRoute | undefined {
  if (key.startsWith("mcp:")) return { source: "mcp", queue: "mcp", name: key };
  if ((SYSTEM_TOOLS as readonly string[]).includes(key)) return { source: "system", queue: "system", name: key };
  if ((LOCAL_TOOLS as readonly string[]).includes(key)) return { source: "local", queue: "device", name: key };
  const m = /^([a-z0-9._-]+)@[1-9]\d*$/.exec(key);
  if (m?.[1]) {
    const queue = REGISTRY_QUEUES[m[1]];
    return queue ? { source: "registry", queue, name: m[1] } : undefined;
  }
  return undefined;
}

/** Ключ операции для идемпотентности побочных эффектов (спека `tool-execution`; концепт 7.3). */
export function idempotencyKey(workflowId: string, toolCallId: string): string {
  return `${workflowId}/${toolCallId}`;
}
