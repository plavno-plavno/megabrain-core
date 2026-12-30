import { z } from "zod";

const minutes = z.number().int().min(5).max(43200);
const instant = z.iso.datetime({ offset: true });
const text = z.string().trim().min(1).max(1200);
const scalar = z.union([z.string().max(256), z.number(), z.boolean()]);
export const SourceName = z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/);
export const ObjectKey = z.string().regex(/^[a-zA-Z0-9_.:-]{1,100}$/);
export const UNTIL_CANCELLED = "9999-12-31T00:00:00.000Z";
const fieldName = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const jobSource = z.strictObject({
  name: SourceName,
  object: z.string().trim().min(1).max(2048).describe("Публичный URL, текст запроса или идентификатор из list_task_sources"),
  field: fieldName.optional().describe("web.api: поле JSON или числовое поле строки"),
  rowKey: fieldName.optional().describe("web.api: поле идентификатора в массиве объектов"),
  keys: z.array(z.string().min(1).max(32)).min(1).max(8).optional().describe("web.api: значения rowKey в порядке выдачи"),
  contains: z.string().trim().min(1).max(120).optional().describe("web.page: оставить строки с заданным текстом"),
});
const recurringTriggers = [
  z.strictObject({
    kind: z.literal("cron"),
    expression: z.string().trim().min(9).max(80).describe("Пять полей, числа или *, шаг минут */5, */10, */15, */20, */30"),
    timeZone: z.string().min(1).max(80),
  }),
  z.strictObject({
    kind: z.literal("daily"),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59),
    timeZone: z.string().min(1).max(80),
  }),
  z.strictObject({ kind: z.literal("interval"), everyMinutes: minutes }),
  z.strictObject({ kind: z.literal("event"), fallbackMinutes: minutes }),
] as const;
export const TaskRouting = z.strictObject({
  ownership: z.enum(["personal", "space"]),
  destination: z.enum(["owner", "thread"]),
  notifications: z.enum(["profile", "in_app", "attention_only", "email"]),
});
const analyst = z.strictObject({ agentId: SourceName, version: z.number().int().positive() });
export const TaskControl = z.strictObject({
  id: z.string().min(1).max(200),
  command: z.enum(["pause", "resume", "cancel", "restart", "reschedule"]),
  revision: z.number().int().positive().optional(),
  everyMinutes: minutes.optional(),
});
export const TaskRequest = z.strictObject({
  routing: TaskRouting.optional().describe("Required in Spaces. Ask the user for each missing choice."),
  executor: analyst.optional().describe("Optional analyst, exactly as returned by list_task_sources."),
  title: z.string().trim().min(1).max(120),
  trigger: z.discriminatedUnion("kind", [z.strictObject({ kind: z.literal("at"), at: instant }), ...recurringTriggers]),
  context: z.enum(["none", "dialog", "thread", "space"]),
  source: jobSource.optional(),
  formula: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .optional()
    .describe(
      "Расчёт по variables одного источника. Разрешены числа, имена полей, скобки, + - * / abs(x). Порог передай отдельно в filter.",
    ),
  aggregate: z
    .enum(["sum", "count", "min", "max"])
    .optional()
    .describe("Для числовой серии — выполнить расчёт кодом перед фильтром и моделью"),
  filter: z
    .discriminatedUnion("op", [
      z.strictObject({ op: z.literal("present") }),
      z.strictObject({ op: z.literal("changed") }),
      z.strictObject({ op: z.literal("always") }),
      z.strictObject({ op: z.literal("equals"), value: scalar }),
      z.strictObject({ op: z.enum(["above", "below"]), value: z.number() }),
    ])
    .optional(),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("notify"), message: text }),
    z.strictObject({
      kind: z.literal("analyze"),
      instruction: text,
      maxCalls: z.number().int().min(1).max(200),
      additionalSource: z
        .strictObject({ name: SourceName, object: ObjectKey, aggregate: z.enum(["sum", "count", "min", "max"]).optional() })
        .optional()
        .describe("One additional read after source, with the same access scope."),
      review: z
        .strictObject({ executor: analyst, instruction: text })
        .optional()
        .describe("Second analyst. Receives only the draft and produces the final result."),
    }),
    z.strictObject({ kind: z.literal("transfer"), destination: SourceName }),
  ]),
  finish: z.enum(["first", "repeat"]),
  expiresAt: instant,
});
/** Only the planner accepts relative times. Persisted tasks always use TaskRequest. */
export const TaskDraft = TaskRequest.extend({
  trigger: z.discriminatedUnion("kind", [
    ...recurringTriggers,
    z.strictObject({
      kind: z.literal("local"),
      date: z.union([z.enum(["today", "tomorrow"]), z.iso.date()]).describe("YYYY-MM-DD без часов либо today, tomorrow"),
      hour: z.number().int().min(0).max(23),
      minute: z.number().int().min(0).max(59),
      timeZone: z.string().min(1).max(80).describe("Зона IANA, например Europe/Minsk"),
    }),
    z.strictObject({ kind: z.literal("after"), delayMinutes: z.number().int().min(1).max(129599) }),
  ]),
  untilCancelled: z.literal(true).optional().describe("Только для явного запроса на постоянное поручение до отмены"),
  durationDays: z.number().int().min(1).max(90).optional().describe("Только если пользователь задал срок в днях"),
  expiresAt: instant.optional().describe("Только для явной даты окончания. Не задавай для напоминаний"),
});
export type TaskRequest = z.infer<typeof TaskRequest>;
export type TaskMode = "code" | "agent" | "hybrid";
export interface TaskPlan extends TaskRequest {
  id: string;
  tenant: string;
  owner: string;
  agentId: string;
  version: number;
  spaceId?: string;
  threadId?: string;
  conversationId?: string;
  mode: TaskMode;
  delegatedBy?: { agentId: string; version: number };
  additionalHash?: string;
  bindingHash?: string;
  program?: (string | number)[];
}
export type TaskFault = "access" | "source" | "conflict" | "verify" | "budget" | "model" | "delivery" | "runtime" | "schedule";
export interface TaskCounters {
  checks: number;
  calls: number;
  tokens: number;
  matches: number;
  skipped: number;
}
export interface TaskStep {
  kind: "read" | "analyze";
  name: string;
  version?: number;
  status: "completed" | "failed" | "skipped";
  durationMs?: number;
  tokens?: number;
}
export interface TaskReport extends TaskCounters {
  steps?: TaskStep[];
  id: string;
  tenant: string;
  owner: string;
  agentId: string;
  title: string;
  context: TaskPlan["context"];
  routing?: TaskRequest["routing"];
  threadId?: string;
  executorVersion?: number;
  contextId?: string;
  spaceId?: string;
  trigger: TaskPlan["trigger"];
  source?: TaskPlan["source"];
  action: TaskRequest["action"]["kind"];
  aggregate?: TaskPlan["aggregate"];
  predicate?: NonNullable<TaskPlan["filter"]>["op"];
  mode: TaskMode;
  expiresAt: string;
  maxCalls: number;
  status: "waiting_approval" | "waiting" | "running" | "paused" | "failed" | "completed" | "expired" | "cancelled";
  approval?: TaskCheck["approval"];
  revision: number;
  nextAt?: number;
  lastAt?: number;
  fault?: TaskFault;
}
export interface TaskCheck {
  steps?: TaskStep[];
  approval?: { hash: string; value: string; destination: string };
  hash?: string;
  message?: string;
  skipped?: boolean;
  fault?: TaskFault;
  calls?: number;
  tokens?: number;
}
export interface RecurringActivities {
  recordTask(report: TaskReport): Promise<void>;
  checkTask(input: { plan: TaskPlan; check: number; calls: number; previous?: string; approved?: string }): Promise<TaskCheck>;
  deliverTask(input: { plan: TaskPlan; check: number; message: string }): Promise<void>;
  taskCalendar(plan: TaskPlan, remove: boolean): Promise<number | undefined>;
}

// Events are hints. Only the bound reader can supply the value that will be processed.
export const TaskEvent = z.strictObject({ eventId: z.string().min(1).max(160), name: SourceName, object: ObjectKey });
export type TaskEvent = z.infer<typeof TaskEvent>;
