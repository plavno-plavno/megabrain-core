import { z } from "zod";
import type { TaskPlan } from "@megabrain/contracts";
import { checkHost, webFetchTool, type WebFetchResult } from "./tools/builtin/web-fetch.js";
import { ToolError } from "./tools/types.js";

type Source = NonNullable<TaskPlan["source"]>;
export const sources = new Map([
  ["web.page", { read: "web.fetch@1", description: "Публичный URL страницы в object. contains выбирает строки по подстроке." }],
  [
    "web.api",
    {
      read: "web.fetch@1",
      description:
        'Публичный URL JSON в object + field. Для массива числовых значений добавь rowKey и keys. Курсы НБ РБ: object=https://api.nbrb.by/exrates/rates?periodicity=0, rowKey=Cur_Abbreviation, keys=["USD","EUR"], field=Cur_OfficialRate.',
    },
  ],
  ["web.search", { read: "web.search@1", description: "Публичный поисковый запрос в object. Без персональных данных и секретов." }],
  ["context", { read: "context.search@1", description: "Поиск по доступным документам. Передай запрос в object." }],
  ["telegram", { read: "context.search@1", description: "Активный чат Telegram. В object передай доступный идентификатор привязки." }],
]);

export function validateSource(s: Source) {
  const invalid = () => {
    throw new ToolError("invalid_input", "Проверьте URL и параметры выбранного источника");
  };
  if (s.name === "web.page" || s.name === "web.api") {
    const url = URL.parse(s.object);
    if (
      !url ||
      !["https:", "http:"].includes(url.protocol) ||
      url.port ||
      url.hash ||
      !url.hostname.includes(".") ||
      [...url.searchParams.keys()].some((k) => /token|signature|password|secret|key|authorization/i.test(k))
    )
      return invalid();
    checkHost(url);
  } else if (s.object.length > 500 || (s.name === "telegram" && !z.uuid().safeParse(s.object).success)) invalid();
  if (s.contains && s.name !== "web.page") invalid();
  if (s.name === "web.api") {
    if (!s.field || !!s.rowKey !== !!s.keys || (s.keys && new Set(s.keys).size !== s.keys.length)) invalid();
  } else if (s.field || s.rowKey || s.keys) invalid();
}

export function publicLabel(s: Source) {
  const object =
    s.name === "web.page" || s.name === "web.api" ? new URL(s.object).hostname.slice(0, 200) : s.name === "telegram" ? "Telegram" : "Поиск";
  return { name: s.name, object };
}

export function project(s: Source, text: string) {
  const missing = (): never => {
    throw new ToolError("source", "Источник не вернул выбранные поля");
  };
  if (s.name === "web.page") {
    const lines = text
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter((x) => x && (!s.contains || x.toLowerCase().includes(s.contains.toLowerCase())));
    return lines.join("\n") || missing();
  }
  const data: unknown = JSON.parse(text);
  const field = (row: unknown, key: string): unknown =>
    row && typeof row === "object" && Object.hasOwn(row, key) ? (row as Record<string, unknown>)[key] : missing();
  if (!s.keys) return z.union([z.number(), z.boolean(), z.string().trim().min(1).max(6000)]).parse(field(data, s.field!));
  if (!Array.isArray(data) || data.length > 10000) return missing();
  const entries = s.keys.map((key) => {
    const matches = data.filter((row) => String(field(row, s.rowKey!)) === key);
    if (matches.length !== 1) return missing();
    return { key, value: z.number().parse(field(matches[0], s.field!)) };
  });
  return entries.length === 1 ? entries[0]!.value : entries.map(({ key, value }) => key + " " + value).join(", ");
}

const reader = webFetchTool({ maxBytes: 1_000_000, timeoutMs: 20000 });
export type JobReader = (plan: TaskPlan, check: number) => Promise<WebFetchResult>;
export const readPublic: JobReader = async (plan, check) => {
  const key = "poll-" + check;
  return (await reader.execute(
    "web.fetch@1",
    { url: plan.source!.object },
    {
      agentId: plan.agentId,
      tenant: plan.tenant,
      userId: plan.owner,
      runId: plan.id,
      workflowId: plan.id,
      idempotencyKey: plan.id + "/" + key,
      toolCallId: key,
      signal: AbortSignal.timeout(22000),
      heartbeat() {},
    },
  )) as WebFetchResult;
};

export function validCron(expression: string) {
  const fields = expression.split(/\s+/);
  return (
    fields.length === 5 &&
    fields.every((part, i) => {
      if (i === 0 && /^\*\/(5|10|15|20|30)$/.test(part)) return true;
      if (i !== 0 && part === "*") return true;
      return /^\d{1,2}$/.test(part) && Number(part) >= [0, 0, 1, 1, 0][i]! && Number(part) <= [59, 23, 31, 12, 6][i]!;
    })
  );
}
