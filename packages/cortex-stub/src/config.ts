import { readFile } from "node:fs/promises";
import { AgentSpec, ApprovalPolicy } from "@megabrain/contracts";
import { ConnectionInfo, CortexSpaceRole, LlmConnectionInfo, RiskClass } from "@megabrain/contracts/cortex";
import { z } from "zod";

/** Данные заглушки cortex (design, решение 14): всё, что настоящий cortex хранил бы в своей базе. */
export const StubConfig = z.object({
  issuer: z.string().default("megabrain-cortex-stub"),
  tenant: z.string().min(1),
  /** Срок токена полномочий, секунды (cortex: минуты). */
  capabilityTtlSec: z.number().int().positive().default(300),
  /** Срок сессионного токена, секунды (cortex: 1 час). */
  sessionTtlSec: z.number().int().positive().default(3600),
  /** Набор прав длиннее порога уходит в токен хэшем. */
  toolsHashThreshold: z.number().int().positive().default(50),
  /** Токены технических учёток, которым открыт внутренний API. */
  technicalTokens: z.array(z.string().min(8)).min(1),
  /** Проверки номера: `userId → verificationId → {phone, code}`. */
  phoneVerifications: z.record(z.string(), z.record(z.string(), z.object({ phone: z.string(), code: z.string() }))).default({}),
  users: z.record(
    z.string(),
    z.object({
      status: z.enum(["active", "disabled"]).default("active"),
      roles: z.array(z.string()).default(["employee"]),
      email: z.email().nullable(),
      phone: z.string().nullable().default(null),
      preferredChannel: z.enum(["email", "whatsapp"]).nullable().default(null),
      /** Подключённый ящик; токен доступа заглушка выдаёт фиктивный. */
      mailbox: z
        .object({ provider: z.enum(["google", "microsoft"]), address: z.email(), state: z.enum(["connected", "reauth_required"]).default("connected") })
        .nullable()
        .default(null),
      /** Агенты, которые пользователь вправе запускать (`agent:run`). */
      canRun: z.array(z.string()).default([]),
      /** Инструменты, на которые у пользователя нет права. */
      deniedTools: z.array(z.string()).default([]),
    }),
  ),
  agents: z.record(
    z.string(),
    z.object({
      status: z.enum(["active", "stopped"]).default("active"),
      title: z.string(),
      description: z.string().default(""),
      currentVersion: z.number().int().positive().nullable(),
      versions: z.record(z.string(), AgentSpec),
    }),
  ),
  /** Класс риска инструмента; инструмент без класса агентам недоступен (cortex, `tool-registry`). */
  toolRisk: z.record(z.string(), RiskClass),
  /** Политика согласования по умолчанию от класса риска (cortex, `connection-registry`). */
  approvalByRisk: z.record(RiskClass, ApprovalPolicy).default({ read: "never", write: "always", external: "always", irreversible: "always" }),
  /** Реестр MCP-подключений. */
  connections: z.record(z.string(), ConnectionInfo.omit({ id: true, status: true })).default({}),
  /** Подключения к LLM из настроек системы; пусто — runtime работает на запасной модели из env. */
  llmConnections: z.array(LlmConnectionInfo).default([]),
  /** Закрытые MCP-подключения: их инструменты не попадают в права. */
  closedConnections: z.array(z.string()).default([]),
  /** Совместные пространства и их состав/ростер для внутреннего API и тестов. */
  spaces: z
    .record(
      z.string(),
      z.object({
        title: z.string(),
        status: z.enum(["active", "archived"]).default("active"),
        quotaBytes: z.number().int().positive().default(5 * 1024 * 1024 * 1024),
        members: z.record(z.string(), CortexSpaceRole).default({}),
        agents: z.array(z.string()).default([]),
        connections: z
          .array(
            z.object({
              id: z.string().min(1),
              allowedTools: z.array(z.string().min(1)).optional(),
            }),
          )
          .default([]),
      }),
    )
    .default({}),
});
export type StubConfig = z.infer<typeof StubConfig>;
export type StubConfigInput = z.input<typeof StubConfig>;

export async function loadStubConfig(path: string): Promise<StubConfig> {
  return StubConfig.parse(JSON.parse(await readFile(path, "utf8")));
}
