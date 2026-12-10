import { z } from "zod";
import type { LOCAL_TOOLS, SYSTEM_TOOLS } from "@megabrain/contracts";
import { FsListArgs, FsReadArgs, FsSearchArgs, FsStatArgs, FsUploadArgs } from "@megabrain/contracts";

/** Описание инструмента для модели: что делает и какие аргументы принимает. */
export interface ToolDescriptor {
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const schema = (s: z.ZodType): Record<string, unknown> => {
  const j = z.toJSONSchema(s, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete j.$schema;
  return j;
};

/** Встроенные инструменты реестра (по имени без версии). */
export const BUILTIN_DESCRIPTORS: Readonly<Record<string, ToolDescriptor>> = {
  "web.fetch": {
    description: "Загрузить веб-страницу по абсолютному URL (http/https) и вернуть её заголовок и текст. Внутренние адреса недоступны.",
    inputSchema: schema(z.object({ url: z.string().describe("Абсолютный URL страницы") })),
  },
  "doc.parse": {
    description: "Извлечь текст из документа (PDF, DOCX, текст) по ссылке хранилища или пути в пространстве пользователя.",
    inputSchema: schema(z.union([z.object({ ref: z.string() }), z.object({ path: z.string() })])),
  },
  "space.read": {
    description: "Прочитать текст файла из пространства пользователя по пути (inbox/, docs/, artifacts/). Не подходит для изображений — для PNG/JPEG/WebP используйте image.analyze.",
    inputSchema: schema(z.object({ path: z.string(), offset: z.number().int().optional(), length: z.number().int().optional() })),
  },
  "space.delete": {
    description: "Удалить файл из пространства пользователя по пути. Только с согласия пользователя; прежние версии остаются в хранилище.",
    inputSchema: schema(z.object({ path: z.string() })),
  },
  "space.save_artifact": {
    description: "Сохранить результат работы (отчёт, таблицу) как артефакт в папку текущего запуска.",
    inputSchema: schema(
      z.object({ name: z.string().describe("Имя файла"), title: z.string(), content: z.string(), mediaType: z.string().optional(), sources: z.array(z.string()).optional() }),
    ),
  },
};

/** Системные инструменты harness'а. */
export const SYSTEM_DESCRIPTORS: Readonly<Record<(typeof SYSTEM_TOOLS)[number], ToolDescriptor>> = {
  "skill.load": {
    description: "Загрузить полный текст скилла по имени из списка скиллов в инструкциях.",
    inputSchema: schema(z.object({ name: z.string() })),
  },
  list_agents: {
    description: "Список агентов, которых пользователь может запустить: идентификатор, название, описание.",
    inputSchema: schema(z.object({})),
  },
  run_agent: {
    description:
      "Запустить агента фермы для длинной задачи. Возвращается сразу; итог придёт позже и будет показан пользователю. " +
      "Вложения — файлы пространства пользователя, которые агент сможет прочитать только в этом запуске.",
    inputSchema: schema(z.object({ agentId: z.string(), task: z.string(), attach: z.array(z.string()).optional() })),
  },
  create_watch: {
    description: "Создать наблюдение за веб-страницей: проверять с интервалом и сообщить, когда выполнится условие.",
    inputSchema: schema(
      z.object({
        url: z.string(),
        condition: z.string().describe("Что должно произойти, своими словами"),
        // Обязательны, чтобы пользователь видел итоговые параметры в запросе подтверждения.
        interval: z.string().describe("Интервал проверки, например 1h; если пользователь не назвал — 1h"),
        until: z.string().describe("Дата окончания, ISO 8601; если пользователь не назвал — через 30 дней"),
        channel: z.enum(["email", "whatsapp"]).optional(),
        title: z.string().optional().describe("Короткое название наблюдения для списка и уведомлений"),
      }),
    ),
  },
  list_watches: { description: "Наблюдения пользователя и их состояние.", inputSchema: schema(z.object({})) },
  cancel_watch: { description: "Отменить наблюдение по идентификатору.", inputSchema: schema(z.object({ watchId: z.string() })) },
  "image.analyze": {
    description:
      "Распознать и описать изображение (PNG, JPEG, WebP, GIF, BMP) из пространства пользователя (inbox/, docs/, artifacts/) с помощью визуальной модели: прочитать текст со скриншота, разобрать таблицы, графики, схемы и элементы интерфейса.",
    inputSchema: schema(
      z.object({
        path: z.string().min(1).describe("Путь к изображению в пространстве (например, inbox/screenshot.png)"),
        prompt: z.string().min(1).optional().describe("Конкретный вопрос или задача по изображению (необязательно)"),
      }),
    ),
  },
};

/** Локальные инструменты устройства (исполняет клиент). */
export const LOCAL_DESCRIPTORS: Readonly<Record<(typeof LOCAL_TOOLS)[number], ToolDescriptor>> = {
  "fs.list": { description: "Содержимое папки на компьютере пользователя (в пределах открытой им папки).", inputSchema: schema(FsListArgs) },
  "fs.stat": { description: "Свойства файла или папки на компьютере пользователя.", inputSchema: schema(FsStatArgs) },
  "fs.search": { description: "Поиск файлов по имени или содержимому в открытой папке пользователя.", inputSchema: schema(FsSearchArgs) },
  "fs.read": { description: "Прочитать фрагмент текста файла с компьютера пользователя.", inputSchema: schema(FsReadArgs) },
  "fs.upload": {
    description: "Загрузить файл с компьютера пользователя в его пространство (inbox/). Пользователь подтверждает отправку на устройстве.",
    inputSchema: schema(FsUploadArgs.pick({ root: true, path: true })),
  },
};
