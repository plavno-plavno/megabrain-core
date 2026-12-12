// Generates OpenAPI 3.1 for the Space service from `src/space.ts` schemas (task 3.5).
// Run: pnpm --filter @megabrain/contracts space:openapi
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import * as S from "../src/space.ts";

const out = fileURLToPath(new URL("../../../docs/api/space.openapi.json", import.meta.url));

const named: Record<string, z.ZodType> = {
  FileEntry: S.FileEntry,
  SpaceError: S.SpaceError,
  CreateSpaceRequest: S.CreateSpaceRequest,
  CreateSpaceResponse: S.CreateSpaceResponse,
  QuotaResponse: S.QuotaResponse,
  ListFilesResponse: S.ListFilesResponse,
  FileVersionsResponse: S.FileVersionsResponse,
  ReadFileRequest: S.ReadFileRequest,
  ReadFileResponse: S.ReadFileResponse,
  WriteFileRequest: S.WriteFileRequest,
  DeleteFileResponse: S.DeleteFileResponse,
  DownloadUrlRequest: S.DownloadUrlRequest,
  SignedUrlResponse: S.SignedUrlResponse,
  CreateUploadRequest: S.CreateUploadRequest,
  CreateUploadResponse: S.CreateUploadResponse,
  ConfirmUploadRequest: S.ConfirmUploadRequest,
  SaveArtifactRequest: S.SaveArtifactRequest,
  ArtifactCard: S.ArtifactCard,
  PinArtifactRequest: S.PinArtifactRequest,
  PinArtifactResponse: S.PinArtifactResponse,
  CreateGrantRequest: S.CreateGrantRequest,
  Grant: S.Grant,
  CloseRunResponse: S.CloseRunResponse,
  SpaceSummaryResponse: S.SpaceSummaryResponse,
};

const schemas: Record<string, unknown> = {};
for (const [name, schema] of Object.entries(named)) {
  const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete json.$schema;
  schemas[name] = json;
}

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (name: string) => ({ "application/json": { schema: ref(name) } });
const ok = (name: string, description = "OK") => ({ description, content: json(name) });
const err = (description: string) => ({ description, content: json("SpaceError") });
const errors = {
  "400": err("Некорректный запрос"),
  "401": err("Нет действительного токена"),
  "403": err("Нет права на ресурс"),
  "404": err("Не найдено (в том числе чужой ресурс)"),
};
const queryParam = (name: string, description: string) => ({
  name,
  in: "query",
  required: true,
  description,
  schema: { type: "string" },
});
const idParam = (name: string) => ({ name, in: "path", required: true, schema: { type: "string" } });
const technical = [{ technicalToken: [] }];

const doc = {
  openapi: "3.1.0",
  info: {
    title: "megabrain Space-сервис",
    version: "1.0.0",
    description:
      "Пространство пользователя: каталог, файлы, загрузка с устройства, артефакты агентов и гранты на запуск. " +
      "Сгенерировано из packages/contracts/src/space.ts; не править вручную.",
    license: { name: "Proprietary", identifier: "LicenseRef-Proprietary" },
  },
  servers: [{ url: "http://127.0.0.1:8090/v1", description: "Локальный стенд" }],
  security: [{ capabilityToken: [] }],
  tags: [
    { name: "spaces", description: "Пространства" },
    { name: "files", description: "Файлы и каталог" },
    { name: "uploads", description: "Загрузка с устройства" },
    { name: "artifacts", description: "Артефакты агентов" },
    { name: "grants", description: "Гранты на запуск" },
  ],
  paths: {
    "/spaces": {
      post: {
        tags: ["spaces"],
        operationId: "createSpace",
        summary: "Создать пространство (идемпотентно)",
        security: technical,
        requestBody: { required: true, content: json("CreateSpaceRequest") },
        responses: { "200": ok("CreateSpaceResponse"), "400": errors["400"], "401": errors["401"] },
      },
    },
    "/quota": {
      get: {
        tags: ["spaces"],
        operationId: "getQuota",
        summary: "Использование и квоты",
        responses: { "200": ok("QuotaResponse"), "401": errors["401"] },
      },
    },
    "/files": {
      get: {
        tags: ["files"],
        operationId: "listFiles",
        summary: "Каталог раздела",
        parameters: [queryParam("prefix", "Префикс раздела, например docs/")],
        responses: { "200": ok("ListFilesResponse"), "401": errors["401"], "403": errors["403"] },
      },
      delete: {
        tags: ["files"],
        operationId: "deleteFile",
        summary: "Удалить файл (только harness владельца)",
        parameters: [queryParam("path", "Путь файла")],
        responses: { "200": ok("DeleteFileResponse"), "401": errors["401"], "403": errors["403"], "404": errors["404"] },
      },
    },
    "/files/versions": {
      get: {
        tags: ["files"],
        operationId: "listFileVersions",
        summary: "Версии файла",
        parameters: [queryParam("path", "Путь файла")],
        responses: { "200": ok("FileVersionsResponse"), "401": errors["401"], "403": errors["403"], "404": errors["404"] },
      },
    },
    "/files/read": {
      post: {
        tags: ["files"],
        operationId: "readFile",
        summary: "Прочитать текст файла (помечен как недоверенный)",
        requestBody: { required: true, content: json("ReadFileRequest") },
        responses: { "200": ok("ReadFileResponse"), ...errors },
      },
    },
    "/files/write": {
      post: {
        tags: ["files"],
        operationId: "writeFile",
        summary: "Записать файл (новая версия поверх существующего)",
        requestBody: { required: true, content: json("WriteFileRequest") },
        responses: {
          "200": ok("FileEntry"),
          ...errors,
          "409": err("Конфликт версий (expectedSha256 не совпал с текущей версией)"),
          "413": err("Квота превышена"),
        },
      },
    },
    "/files/download-url": {
      post: {
        tags: ["files"],
        operationId: "createDownloadUrl",
        summary: "Временная ссылка на скачивание",
        requestBody: { required: true, content: json("DownloadUrlRequest") },
        responses: { "200": ok("SignedUrlResponse"), ...errors },
      },
    },
    "/uploads": {
      post: {
        tags: ["uploads"],
        operationId: "createUpload",
        summary: "Ссылка на загрузку одного объекта в inbox/",
        requestBody: { required: true, content: json("CreateUploadRequest") },
        responses: { "200": ok("CreateUploadResponse"), ...errors, "413": err("Квота превышена") },
      },
    },
    "/uploads/{uploadId}/confirm": {
      post: {
        tags: ["uploads"],
        operationId: "confirmUpload",
        summary: "Подтвердить загрузку: сверка и запись каталога",
        parameters: [idParam("uploadId")],
        requestBody: { required: true, content: json("ConfirmUploadRequest") },
        responses: { "200": ok("FileEntry"), ...errors, "409": err("Размер или хэш не совпали") },
      },
    },
    "/artifacts": {
      post: {
        tags: ["artifacts"],
        operationId: "saveArtifact",
        summary: "Сохранить артефакт в папку запуска",
        requestBody: { required: true, content: json("SaveArtifactRequest") },
        responses: { "200": ok("ArtifactCard"), ...errors },
      },
    },
    "/artifacts/{artifactId}/pin": {
      post: {
        tags: ["artifacts"],
        operationId: "pinArtifact",
        summary: "Закрепить или открепить артефакт (роль owner или editor)",
        parameters: [idParam("artifactId")],
        requestBody: { required: true, content: json("PinArtifactRequest") },
        responses: { "200": ok("PinArtifactResponse"), ...errors },
      },
    },
    "/grants": {
      post: {
        tags: ["grants"],
        operationId: "createGrant",
        summary: "Открыть ресурс дочернему запуску на чтение",
        requestBody: { required: true, content: json("CreateGrantRequest") },
        responses: { "200": ok("Grant"), ...errors },
      },
    },
    "/grants/{grantId}": {
      delete: {
        tags: ["grants"],
        operationId: "revokeGrant",
        summary: "Отозвать грант",
        parameters: [idParam("grantId")],
        responses: { "200": ok("Grant"), "401": errors["401"], "403": errors["403"], "404": errors["404"] },
      },
    },
    "/runs/{runId}/close": {
      post: {
        tags: ["grants"],
        operationId: "closeRun",
        summary: "Запуск завершён: погасить его гранты",
        security: technical,
        parameters: [idParam("runId")],
        responses: { "200": ok("CloseRunResponse"), "401": errors["401"] },
      },
    },
    "/internal/spaces/{tenant}/{spaceId}/summary": {
      get: {
        tags: ["spaces"],
        operationId: "getSpaceSummary",
        summary: "Метаданная сводка пространства без имён и содержимого файлов",
        security: technical,
        parameters: [idParam("tenant"), idParam("spaceId")],
        responses: { "200": ok("SpaceSummaryResponse"), "401": errors["401"], "404": errors["404"] },
      },
    },
  },
  components: {
    schemas,
    securitySchemes: {
      capabilityToken: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "Токен полномочий запуска (aud megabrain-run)",
      },
      technicalToken: { type: "http", scheme: "bearer", description: "Токен технической учётки платформы" },
    },
  },
};

await writeFile(out, JSON.stringify(doc, null, 2) + "\n");
console.log(`written ${out}`);
