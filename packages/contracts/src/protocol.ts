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
  /** Файлы пространства владельца, приложенные к реплике (пути `inbox/…`, `docs/…`, `artifacts/…`). */
  attachments: z.array(z.string().min(1).max(1024)).max(10).optional(),
});

// Файлы пространства владельца (спека `client-gateway`, «Файлы пространства в клиенте»). Шлюз обращается
// к Space-сервису от имени harness'а владельца из проверенного токена; ответ несёт тот же `requestId`.
const requestId = id;

export const FilesList = z.object({
  type: z.literal("files.list"),
  requestId,
  /** Префикс раздела: `inbox/`, `docs/`, `artifacts/`; без префикса — все разделы, кроме служебного. */
  prefix: z.string().max(1024).optional(),
});

export const FilesUpload = z.object({
  type: z.literal("files.upload"),
  requestId,
  /** Имя файла без пути; файл ложится в `inbox/`. */
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
  mediaType: z.string().max(200).optional(),
});

export const FilesUploadConfirm = z.object({
  type: z.literal("files.upload.confirm"),
  requestId,
  uploadId: id,
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Текст, извлечённый клиентом из PDF, DOCX, XLSX: агент читает его вместо двоичного файла. */
  text: z.string().max(2_000_000).optional(),
});

export const FilesDownload = z.object({
  type: z.literal("files.download"),
  requestId,
  path: z.string().min(1).max(1024),
});

// Диалоги пользователя (спека `client-gateway`, «Список и переключение диалогов»). Адресат — harness из токена.
const conversationId = z.string().min(1).max(100);

export const ConversationsList = z.object({ type: z.literal("conversations.list"), requestId });
/** Текст диалога без переключения: текущего или архивного. */
export const ConversationsRead = z.object({ type: z.literal("conversations.read"), requestId, conversationId });
/** Сделать диалог текущим; без `conversationId` — начать новый. */
export const ConversationsSwitch = z.object({ type: z.literal("conversations.switch"), requestId, conversationId: conversationId.optional() });

/** Удаление файла владельца; прежние версии остаются в хранилище. */
export const FilesDelete = z.object({
  type: z.literal("files.delete"),
  requestId,
  path: z.string().min(1).max(1024),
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
  FilesList,
  FilesUpload,
  FilesUploadConfirm,
  FilesDownload,
  FilesDelete,
  ConversationsList,
  ConversationsRead,
  ConversationsSwitch,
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
  "files.list",
  "files.upload",
  "files.upload.confirm",
  "files.download",
  "files.delete",
  "conversations.list",
  "conversations.read",
  "conversations.switch",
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
  /** Сохранённый артефакт (`space.save_artifact`): владелец видит карточку и может открыть файл. */
  artifact: z.object({ path: z.string().max(1024), title: z.string().max(500), mediaType: z.string().max(200) }).optional(),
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

/** Harness переключил текущий диалог: устройство показывает его, текст — через `conversations.read`. */
export const ConversationSwitched = z.object({
  type: z.literal("conversation.switched"),
  ...streamed,
  conversationId,
});

/** Реплика диалога в виде для показа: только текст пользователя и ассистента. */
const ShownMessage = z.object({
  role: z.enum(["user", "assistant"]),
  id: id,
  text: text,
  attachments: z.array(z.string().max(1024)).max(10).optional(),
});

/** Снимок диалога: отдаётся вместо пропуска, когда курсор клиента старше хранимого потока. */
export const StreamSnapshot = z.object({
  type: z.literal("stream.snapshot"),
  /** Курсор, с которого продолжится поток после снимка. */
  cursor: Cursor,
  messages: z.array(ShownMessage).max(1000),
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

/** Запись каталога пространства в виде для клиента. */
export const SpaceFile = z.object({
  path: z.string().max(1024),
  size: z.number().int().nonnegative(),
  mediaType: z.string().max(200),
  createdAt: z.string().max(40),
  author: z.object({ user: z.string(), agent: z.string().optional(), runId: z.string().optional() }),
});

export const FilesListing = z.object({ type: z.literal("files.listing"), requestId, files: z.array(SpaceFile).max(5000) });
export const FilesUploadReady = z.object({
  type: z.literal("files.upload.ready"),
  requestId,
  uploadId: id,
  /** Временная ссылка загрузки (PUT) ровно одного объекта. */
  url: z.string().max(4096),
  targetPath: z.string().max(1024),
  expiresAt: z.string().max(40),
  maxBytes: z.number().int().positive(),
});
export const FilesUploaded = z.object({ type: z.literal("files.uploaded"), requestId, file: SpaceFile });
export const FilesDeleted = z.object({ type: z.literal("files.deleted"), requestId, path: z.string().max(1024) });
export const FilesDownloadReady = z.object({ type: z.literal("files.download.ready"), requestId, url: z.string().max(4096), expiresAt: z.string().max(40) });

/** Диалог в списке: название по первой реплике, время последней реплики, число реплик. */
export const ConversationSummary = z.object({
  id: conversationId,
  title: z.string().max(200),
  updatedAt: z.string().max(40),
  messageCount: z.number().int().nonnegative(),
});
export const ConversationsListing = z.object({
  type: z.literal("conversations.listing"),
  requestId,
  currentId: conversationId,
  /** Текущий диалог и архив, новые сверху. */
  conversations: z.array(ConversationSummary).max(500),
});
export const ConversationsTranscript = z.object({ type: z.literal("conversations.transcript"), requestId, conversationId, messages: z.array(ShownMessage).max(1000) });
export const ConversationsSwitched = z.object({ type: z.literal("conversations.switched"), requestId, conversationId, messages: z.array(ShownMessage).max(1000) });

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
  FilesListing,
  FilesUploadReady,
  FilesUploaded,
  FilesDownloadReady,
  FilesDeleted,
  ConversationSwitched,
  ConversationsListing,
  ConversationsTranscript,
  ConversationsSwitched,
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
  ConversationSwitched,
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
export type SpaceFile = z.infer<typeof SpaceFile>;
export type FilesListing = z.infer<typeof FilesListing>;
export type FilesUploadReady = z.infer<typeof FilesUploadReady>;
export type FilesUploaded = z.infer<typeof FilesUploaded>;
export type FilesDownloadReady = z.infer<typeof FilesDownloadReady>;
export type ConversationSummary = z.infer<typeof ConversationSummary>;
export type ShownMessage = z.infer<typeof ShownMessage>;

/** Блок вложений в тексте реплики для модели; шлюз отделяет его при показе снимка диалога. */
const ATTACH_OPEN = "\n\n<attachments>\n";
const ATTACH_CLOSE = "\n</attachments>";

/** Текст реплики для модели: вложения перечислены отдельным блоком, читать их — через `space.read`. */
export function withAttachments(text: string, attachments: readonly string[] | undefined): string {
  if (!attachments?.length) return text;
  return `${text}${ATTACH_OPEN}Пользователь приложил файлы из своего пространства, прочитай их через space.read:\n${attachments.map((p) => `- ${p}`).join("\n")}${ATTACH_CLOSE}`;
}

/** Обратное к `withAttachments`: текст реплики и пути вложений. */
export function splitAttachments(content: string): { text: string; attachments?: string[] } {
  const at = content.lastIndexOf(ATTACH_OPEN);
  if (at < 0 || !content.endsWith(ATTACH_CLOSE)) return { text: content };
  const block = content.slice(at + ATTACH_OPEN.length, content.length - ATTACH_CLOSE.length);
  const attachments = block.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  return { text: content.slice(0, at), attachments };
}

/** Реплики диалога для показа: текст пользователя без блока вложений и непустые ответы ассистента, не больше 1000 последних. */
export function toShownMessages(messages: readonly { role: string; content?: unknown }[]): ShownMessage[] {
  const out = messages.flatMap((m, i): ShownMessage[] => {
    if (typeof m.content !== "string") return [];
    if (m.role === "user") {
      const { text, attachments } = splitAttachments(m.content);
      return [{ role: "user", id: `${i}`, text, ...(attachments ? { attachments } : {}) }];
    }
    return m.role === "assistant" && m.content ? [{ role: "assistant", id: `${i}`, text: m.content }] : [];
  });
  return out.slice(-1000);
}

/** Название диалога: первая реплика пользователя без вложений, в одну строку. */
export function conversationTitle(messages: readonly { role: string; content?: unknown }[]): string {
  const first = messages.find((m) => m.role === "user" && typeof m.content === "string");
  const text = first ? splitAttachments(first.content as string).text.replace(/\s+/g, " ").trim() : "";
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

const CLIENT_SCHEMAS: Record<ClientMessageType, z.ZodType<ClientMessage>> = {
  "client.hello": ClientHello,
  "user.message": UserMessage,
  "approval.decision": ApprovalDecision,
  "task.cancel": TaskCancel,
  "task.pause": TaskPause,
  "stream.resume": StreamResume,
  "device.result": DeviceResult,
  "files.list": FilesList,
  "files.upload": FilesUpload,
  "files.upload.confirm": FilesUploadConfirm,
  "files.download": FilesDownload,
  "files.delete": FilesDelete,
  "conversations.list": ConversationsList,
  "conversations.read": ConversationsRead,
  "conversations.switch": ConversationsSwitch,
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
