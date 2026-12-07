/**
 * Протокол клиент↔шлюз (спека `client-gateway`, концепт 4.2).
 *
 * Все сообщения — JSON-объекты одного конверта с полем `type`. Версия протокола — `PROTOCOL_VERSION`;
 * клиент передаёт её в `client.hello`. Сообщения потока диалога несут `cursor` — позицию в потоке,
 * по которой клиент возобновляет поток после разрыва (`stream.resume`).
 */
import { z } from "zod";

export const PROTOCOL_VERSION = 1;

const id = z.string().min(1).max(200);
const text = z.string().max(200_000);

/** Позиция события в потоке диалога. Непрозрачная строка; сравнивать курсоры клиенту не нужно. */
export const Cursor = z.string().min(1).max(100);
export type Cursor = z.infer<typeof Cursor>;

/** Локальные инструменты, которые устройство может объявить на этапе 1 (спека `device-tools-bridge`). */
export const LocalToolName = z.enum(["fs.list", "fs.stat", "fs.search", "fs.read", "fs.upload"]);
export type LocalToolName = z.infer<typeof LocalToolName>;

/** Открытая пользователем папка. Локальные инструменты адресуют файлы как «папка + относительный путь». */
export const WorkspaceRoot = z.object({
  id: id,
  name: z.string().min(1).max(500),
  path: z.string().min(1).max(4096),
});
export type WorkspaceRoot = z.infer<typeof WorkspaceRoot>;

/** Коды ошибок `error`. */
export const ErrorCode = z.enum([
  "unknown_type",
  "invalid_message",
  "auth_failed",
  "auth_expired",
  "forbidden",
  "not_found",
  "device_mismatch",
  "conflict",
  "timeout",
  "rate_limited",
  "unavailable",
  "internal",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

// ---------------------------------------------------------------------------------------------
// Клиент → шлюз
// ---------------------------------------------------------------------------------------------

export const ClientHello = z.object({
  type: z.literal("client.hello"),
  protocol: z.literal(PROTOCOL_VERSION),
  deviceId: id,
  capabilities: z.array(LocalToolName).max(20),
  roots: z.array(WorkspaceRoot).max(100),
});

export const UserMessage = z.object({
  type: z.literal("user.message"),
  /** Идентификатор от клиента: повтор с тем же значением не создаёт второй реплики. */
  clientMessageId: id,
  text: text.min(1),
});

export const ApprovalDecision = z.object({
  type: z.literal("approval.decision"),
  requestId: id,
  /** Идентификатор решения от клиента: повтор того же решения не создаёт второго. */
  decisionId: id,
  decision: z.enum(["approve", "reject"]),
});

export const TaskCancel = z.object({ type: z.literal("task.cancel"), taskId: id });
export const TaskPause = z.object({ type: z.literal("task.pause"), taskId: id });

export const StreamResume = z.object({
  type: z.literal("stream.resume"),
  /** Курсор последнего полученного события; без курсора — поток с начала хранимого. */
  cursor: Cursor.optional(),
});

export const DeviceError = z.object({
  code: z.enum([
    "denied_by_user",
    "denied_by_policy",
    "outside_roots",
    "not_found",
    "too_large",
    "unsupported",
    "timeout",
    "failed",
  ]),
  message: z.string().max(2000),
});

export const DeviceResult = z.discriminatedUnion("ok", [
  z.object({ type: z.literal("device.result"), callId: id, ok: z.literal(true), result: z.unknown() }),
  z.object({ type: z.literal("device.result"), callId: id, ok: z.literal(false), error: DeviceError }),
]);

export const ClientMessage = z.union([
  ClientHello,
  UserMessage,
  ApprovalDecision,
  TaskCancel,
  TaskPause,
  StreamResume,
  DeviceResult,
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

export const CLIENT_MESSAGE_TYPES = [
  "client.hello",
  "user.message",
  "approval.decision",
  "task.cancel",
  "task.pause",
  "stream.resume",
  "device.result",
] as const;
export type ClientMessageType = (typeof CLIENT_MESSAGE_TYPES)[number];

// ---------------------------------------------------------------------------------------------
// Шлюз → клиент
// ---------------------------------------------------------------------------------------------

/** Поля, общие для событий потока диалога. */
const streamed = { cursor: Cursor };

export const AssistantDelta = z.object({
  type: z.literal("assistant.delta"),
  ...streamed,
  responseId: id,
  text: text,
});

/** Частичный ответ `responseId` отменён: вызов модели повторён после сбоя, фрагменты придут заново. */
export const AssistantReset = z.object({
  type: z.literal("assistant.reset"),
  ...streamed,
  responseId: id,
});

export const AssistantMessage = z.object({
  type: z.literal("assistant.message"),
  ...streamed,
  responseId: id,
  text: text,
});

export const ToolStarted = z.object({
  type: z.literal("tool.started"),
  ...streamed,
  toolCallId: id,
  tool: z.string().min(1).max(200),
  /** Короткое описание для индикатора; аргументы с путями и данными сюда не попадают. */
  summary: z.string().max(500).optional(),
});

export const ToolFinished = z.object({
  type: z.literal("tool.finished"),
  ...streamed,
  toolCallId: id,
  tool: z.string().min(1).max(200),
  outcome: z.enum(["ok", "failed", "denied", "rejected", "cancelled"]),
});

export const ApprovalRequest = z.object({
  type: z.literal("approval.request"),
  ...streamed,
  requestId: id,
  tool: z.string().min(1).max(200),
  /** Аргументы вызова в виде для показа человеку. */
  args: z.record(z.string(), z.unknown()),
  /** Запуск, который просит согласования: harness пользователя или запуск агента фермы. */
  runId: id,
  agent: z.object({ id: id, version: z.number().int().positive() }).optional(),
  /** На что соглашается пользователь: на один вызов или до конца сессии согласования (`once`). */
  scope: z.enum(["call", "session"]),
});

/** Запрос согласования больше не ожидает решения: решён (возможно, с другого устройства), снят или истёк. */
export const ApprovalResolved = z.object({
  type: z.literal("approval.resolved"),
  ...streamed,
  requestId: id,
  outcome: z.enum(["approved", "rejected", "withdrawn", "expired"]),
});

export const TaskUpdate = z.object({
  type: z.literal("task.update"),
  ...streamed,
  taskId: id,
  kind: z.enum(["agent_run", "watch"]),
  title: z.string().max(500),
  status: z.enum(["running", "paused", "waiting_approval", "completed", "failed", "cancelled", "expired"]),
  summary: z.string().max(4000).optional(),
});

export const Notification = z.object({
  type: z.literal("notification"),
  ...streamed,
  notificationId: id,
  title: z.string().max(500),
  body: z.string().max(4000),
  link: z.string().max(2000).optional(),
});

/** Снимок диалога: отдаётся вместо пропуска, когда курсор клиента старше хранимого потока. */
export const StreamSnapshot = z.object({
  type: z.literal("stream.snapshot"),
  /** Курсор, с которого продолжится поток после снимка. */
  cursor: Cursor,
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        id: id,
        text: text,
      }),
    )
    .max(1000),
  pendingApprovals: z.array(ApprovalRequest.omit({ type: true, cursor: true })).max(100),
  tasks: z.array(TaskUpdate.omit({ type: true, cursor: true })).max(500),
});

/** Адресная команда одному устройству. Не входит в поток диалога: без курсора, при возобновлении не повторяется. */
export const DeviceCall = z.object({
  type: z.literal("device.call"),
  callId: id,
  tool: LocalToolName,
  args: z.record(z.string(), z.unknown()),
  /** Время (ISO 8601), после которого результат сервер уже не примет. */
  deadline: z.iso.datetime(),
});

export const ErrorMessage = z.object({
  type: z.literal("error"),
  code: ErrorCode,
  message: z.string().max(2000),
  /** Тип или идентификатор сообщения клиента, к которому относится ошибка. */
  ref: z.string().max(200).optional(),
});

export const ServerMessage = z.discriminatedUnion("type", [
  AssistantDelta,
  AssistantReset,
  AssistantMessage,
  ToolStarted,
  ToolFinished,
  ApprovalRequest,
  ApprovalResolved,
  TaskUpdate,
  Notification,
  StreamSnapshot,
  DeviceCall,
  ErrorMessage,
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

/** События потока диалога: у каждого есть курсор, и они воспроизводятся при `stream.resume`. */
export const StreamEvent = z.discriminatedUnion("type", [
  AssistantDelta,
  AssistantReset,
  AssistantMessage,
  ToolStarted,
  ToolFinished,
  ApprovalRequest,
  ApprovalResolved,
  TaskUpdate,
  Notification,
]);
export type StreamEvent = z.infer<typeof StreamEvent>;
/** Событие до назначения курсора: его присваивает поток при публикации. */
export type StreamEventDraft = StreamEvent extends infer E ? (E extends { cursor: string } ? Omit<E, "cursor"> : never) : never;

export type ClientHello = z.infer<typeof ClientHello>;
export type UserMessage = z.infer<typeof UserMessage>;
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;
export type DeviceResult = z.infer<typeof DeviceResult>;
export type DeviceCall = z.infer<typeof DeviceCall>;
export type ApprovalRequest = z.infer<typeof ApprovalRequest>;
export type ApprovalResolved = z.infer<typeof ApprovalResolved>;
export type TaskUpdate = z.infer<typeof TaskUpdate>;
export type StreamSnapshot = z.infer<typeof StreamSnapshot>;
export type ErrorMessage = z.infer<typeof ErrorMessage>;

const CLIENT_SCHEMAS: Record<ClientMessageType, z.ZodType<ClientMessage>> = {
  "client.hello": ClientHello,
  "user.message": UserMessage,
  "approval.decision": ApprovalDecision,
  "task.cancel": TaskCancel,
  "task.pause": TaskPause,
  "stream.resume": StreamResume,
  "device.result": DeviceResult,
};

export type ParseClientMessageResult =
  | { readonly ok: true; readonly message: ClientMessage }
  | { readonly ok: false; readonly error: ErrorMessage };

/**
 * Разбирает сырое сообщение клиента. Неизвестный тип и нарушение схемы дают разные коды ошибки
 * (спека `client-gateway`, «Единый конверт протокола»).
 */
export function parseClientMessage(raw: string): ParseClientMessageResult {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: { type: "error", code: "invalid_message", message: "message is not valid JSON" } };
  }
  const typeField = typeof data === "object" && data !== null ? (data as { type?: unknown }).type : undefined;
  if (typeof typeField !== "string") {
    return { ok: false, error: { type: "error", code: "invalid_message", message: "message has no string field type" } };
  }
  if (!(CLIENT_MESSAGE_TYPES as readonly string[]).includes(typeField)) {
    return {
      ok: false,
      error: { type: "error", code: "unknown_type", message: `unknown message type ${typeField}`, ref: typeField.slice(0, 200) },
    };
  }
  // Схема выбирается по типу, чтобы ошибка называла конкретное поле, а не «не подошёл ни один вариант».
  const parsed = CLIENT_SCHEMAS[typeField as ClientMessageType].safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? issue.path.join(".") : "message";
    return {
      ok: false,
      error: { type: "error", code: "invalid_message", message: `${where}: ${issue?.message ?? "invalid"}`, ref: typeField },
    };
  }
  return { ok: true, message: parsed.data };
}
