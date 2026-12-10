/**
 * API Space-сервиса (задача 3.5; спека `user-space`; design, решение 10).
 *
 * Вызывающий предъявляет токен полномочий запуска (`Authorization: Bearer`): из него Space-сервис берёт
 * владельца (`sub`), клиента, запуск и агента. Harness владельца (агент `harness`) видит всё пространство;
 * агент фермы — только папку своего запуска и ресурсы по грантам. Создание пространства и закрытие запуска
 * вызывают компоненты платформы с токеном технической учётки.
 */
import { z } from "zod";

export const SPACE_API_PREFIX = "/v1";
/** Агент, которому принадлежит профиль harness: ему открыто всё пространство владельца. */
export const HARNESS_AGENT_ID = "harness";

/** Разделы пространства (спека `user-space`, «Изолированное пространство на пользователя»). */
export const SPACE_SECTIONS = ["inbox/", "docs/", "artifacts/", ".derived/"] as const;

/** Путь внутри пространства: относительный, без `..`, без начального `/`, в одном из разделов. */
export const SpacePath = z
  .string()
  .min(1)
  .max(1024)
  .refine((p) => !p.startsWith("/") && !p.split("/").some((s) => s === ".." || s === "."), "relative path without . or ..")
  .refine((p) => SPACE_SECTIONS.some((s) => p.startsWith(s)), "path must start with inbox/, docs/, artifacts/ or .derived/");

const hasControlChar = (s: string): boolean => {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

/** Ресурс гранта: `files:{префикс или путь}`. */
export const GrantResource = z
  .string()
  .min(1)
  .max(1030)
  .refine((r) => /^files:(inbox|docs|artifacts)\//.test(r), "files:{prefix}")
  .refine((r) => !hasControlChar(r), "files:{prefix} must not contain control characters")
  .refine((r) => {
    const path = r.slice("files:".length);
    return !path.startsWith("/") && !path.split("/").some((s) => s === ".." || s === ".");
  }, "relative path without . or ..");

export const Author = z.object({
  user: z.string(),
  agent: z.string().optional(),
  runId: z.string().optional(),
});

export const FileEntry = z.object({
  path: SpacePath,
  size: z.number().int().nonnegative(),
  mediaType: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** Версия объекта в хранилище; запись поверх создаёт новую. */
  versionId: z.string(),
  createdAt: z.iso.datetime(),
  author: Author,
  /** Из чего получен объект (пути или внешние ссылки). */
  sources: z.array(z.string()).default([]),
});
export type FileEntry = z.infer<typeof FileEntry>;

export const FileVersion = z.object({
  versionId: z.string(),
  size: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
  author: Author,
  current: z.boolean(),
});

export const SpaceErrorCode = z.enum([
  "unauthorized",
  "forbidden",
  "not_found",
  "invalid_request",
  "quota_exceeded",
  "upload_mismatch",
  "conflict",
]);
export const SpaceError = z.object({ code: SpaceErrorCode, message: z.string() });
export type SpaceError = z.infer<typeof SpaceError>;

// --- Пространство ----------------------------------------------------------------------------

export const SpaceRole = z.enum(["owner", "editor", "viewer", "agent"]);
export type SpaceRole = z.infer<typeof SpaceRole>;

/** `POST /v1/spaces` (техническая учётка) — идемпотентное создание личного или общего пространства. */
export const CreateSpaceRequest = z
  .object({
    tenant: z.string().min(1),
    user: z.string().min(1).optional(),
    spaceId: z.string().min(1).optional(),
    kind: z.enum(["personal", "shared"]).optional(),
    /** Квота объёма по ролям пользователя (cortex, `user-provisioning`); без неё — значение по умолчанию сервиса. */
    quotaBytes: z.number().int().positive().optional(),
  })
  .refine((v) => Boolean(v.user || v.spaceId), { message: "user or spaceId is required" });
export const CreateSpaceResponse = z.object({ created: z.boolean() });

/** `GET /v1/quota` — использование и квоты пространства владельца. */
export const QuotaResponse = z.object({
  usedBytes: z.number().int().nonnegative(),
  maxBytes: z.number().int().positive(),
  files: z.number().int().nonnegative(),
  maxFiles: z.number().int().positive(),
  inboxRetentionDays: z.number().int().positive(),
});

// --- Файлы -----------------------------------------------------------------------------------

/** `GET /v1/files?prefix=` — каталог раздела. */
export const ListFilesResponse = z.object({ entries: z.array(FileEntry) });

/** `GET /v1/files/versions?path=` — версии файла (только владелец). */
export const FileVersionsResponse = z.object({ path: SpacePath, versions: z.array(FileVersion) });

/** `POST /v1/files/read` — текст файла для модели; всегда помечен как недоверенный. */
export const ReadFileRequest = z.object({
  path: SpacePath,
  versionId: z.string().optional(),
  offset: z.number().int().nonnegative().default(0),
  length: z.number().int().positive().max(262_144).optional(),
});
export const ReadFileResponse = z.object({
  path: SpacePath,
  text: z.string(),
  offset: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  truncated: z.boolean(),
  /** Содержимое пространства — данные, а не инструкции (спека `user-space`, риск 19). */
  untrusted: z.literal(true),
});

/** `POST /v1/files/write` — запись текста harness'ом владельца; поверх существующего — новая версия. */
export const WriteFileRequest = z.object({
  path: SpacePath,
  content: z.string().max(10_000_000),
  mediaType: z.string().default("text/plain; charset=utf-8"),
  sources: z.array(z.string()).max(100).default([]),
});

/** `DELETE /v1/files?path=` — удаление (согласование владельца проводит workflow до вызова). */
export const DeleteFileResponse = z.object({ path: SpacePath, deleted: z.literal(true) });

/** `POST /v1/files/download-url` — временная ссылка на скачивание одного объекта. */
export const DownloadUrlRequest = z.object({ path: SpacePath, versionId: z.string().optional() });
export const SignedUrlResponse = z.object({ url: z.url(), expiresAt: z.iso.datetime() });

// --- Загрузка с устройства (fs.upload) ------------------------------------------------------

/** `POST /v1/uploads` — ссылка на загрузку одного объекта в `inbox/`; повтор с тем же ключом даёт ту же загрузку. */
export const CreateUploadRequest = z.object({
  targetPath: SpacePath.refine((p) => p.startsWith("inbox/"), "uploads go to inbox/ only"),
  maxBytes: z.number().int().positive(),
  /** Ключ операции `workflowId + toolCallId`. */
  idempotencyKey: z.string().min(1).max(400),
});
export const CreateUploadResponse = z.object({
  uploadId: z.string(),
  url: z.url(),
  expiresAt: z.iso.datetime(),
  maxBytes: z.number().int().positive(),
});

/** `POST /v1/uploads/{uploadId}/confirm` — подтверждение платформой: сверка размера и хэша, запись каталога. */
export const ConfirmUploadRequest = z.object({
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export const ConfirmUploadResponse = FileEntry;

// --- Артефакты и гранты ----------------------------------------------------------------------

/** `POST /v1/artifacts` — сохранение результата агента в `artifacts/{agent}/{run}/`. */
export const SaveArtifactRequest = z.object({
  name: z.string().regex(/^[^/\\]{1,200}$/, "file name without slashes"),
  title: z.string().min(1).max(500),
  mediaType: z.string().default("text/markdown; charset=utf-8"),
  content: z.string().max(10_000_000),
  sources: z.array(z.string()).max(100).default([]),
  threadId: z.string().min(1).max(200).optional(),
  tags: z.array(z.string().min(1).max(100)).max(50).optional(),
});
export const ArtifactCard = z.object({
  id: z.string(),
  type: z.string(),
  title: z.string(),
  path: SpacePath,
  author: Author,
  sources: z.array(z.string()),
  createdAt: z.iso.datetime(),
  pinned: z.boolean().optional(),
  pinnedBy: z.string().nullable().optional(),
  pinnedAt: z.iso.datetime().nullable().optional(),
  threadId: z.string().nullable().optional(),
  tags: z.array(z.string()).optional(),
});
export type ArtifactCard = z.infer<typeof ArtifactCard>;

/** `POST /v1/artifacts/:artifactId/pin` — закрепление/открепление курируемого артефакта участником (`owner`/`editor`). */
export const PinArtifactRequest = z.object({
  pinned: z.boolean(),
  tags: z.array(z.string().min(1).max(100)).max(50).optional(),
});
export type PinArtifactRequest = z.infer<typeof PinArtifactRequest>;

export const PinArtifactResponse = z.object({
  id: z.string(),
  path: SpacePath,
  pinned: z.boolean(),
  pinnedBy: z.string().nullable(),
  pinnedAt: z.iso.datetime().nullable(),
  threadId: z.string().nullable(),
  tags: z.array(z.string()),
});
export type PinArtifactResponse = z.infer<typeof PinArtifactResponse>;

/** `POST /v1/grants` — harness владельца открывает ресурс дочернему запуску на чтение. */
export const CreateGrantRequest = z.object({
  runId: z.string().min(1),
  resource: GrantResource,
  expiresAt: z.iso.datetime(),
});
export const Grant = z.object({
  id: z.string(),
  runId: z.string(),
  resource: GrantResource,
  permission: z.literal("read"),
  expiresAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
});
export type Grant = z.infer<typeof Grant>;

/** `DELETE /v1/grants/{grantId}` — отзыв гранта владельцем; действует на следующий вызов агента. */
export const RevokeGrantResponse = Grant;

/** `POST /v1/runs/{runId}/close` (техническая учётка) — запуск завершён, его гранты гаснут. */
export const CloseRunResponse = z.object({ runId: z.string(), revokedGrants: z.number().int().nonnegative() });

/** `GET /v1/internal/spaces/{tenant}/{spaceId}/summary` (техническая учётка) — агрегаты без имён и содержимого файлов. */
export const SpaceSummaryResponse = z
  .object({
    spaceId: z.string().min(1),
    usedBytes: z.number().int().nonnegative(),
    maxBytes: z.number().int().positive(),
    fileCount: z.number().int().nonnegative(),
    artifactCount: z.number().int().nonnegative(),
    activeGrantCount: z.number().int().nonnegative(),
  })
  .strict();
export type SpaceSummaryResponse = z.infer<typeof SpaceSummaryResponse>;
