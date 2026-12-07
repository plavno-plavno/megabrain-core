/**
 * Наблюдения (спека `watches`; концепт 10). На этапе 1 цель — только веб-страница.
 */
import { z } from "zod";
import { Duration } from "./agent-spec.js";

export const WatchTarget = z.discriminatedUnion("kind", [z.object({ kind: z.literal("web"), url: z.url({ protocol: /^https?$/ }) })]);

export const WatchSpec = z.object({
  /** Совпадает с ID workflow: `watch/{tenant}/{id}`. */
  id: z.string().regex(/^watch\/[^/]+\/[A-Za-z0-9_-]+$/),
  owner: z.object({ tenant: z.string().min(1), userId: z.string().min(1) }),
  title: z.string().min(1).max(200),
  target: WatchTarget,
  schedule: z.object({ interval: Duration, jitter: Duration.optional() }),
  /** Условие своими словами — его оценивает модель. */
  condition: z.string().min(1).max(2000),
  onMatch: z.object({
    channel: z.enum(["email", "whatsapp"]).optional(),
    then: z.union([z.literal("stop"), z.object({ continueWithCooldown: Duration })]),
  }),
  exit: z.object({
    expiresAt: z.iso.datetime(),
    maxChecks: z.number().int().positive().optional(),
    maxConsecutiveErrors: z.number().int().positive(),
  }),
  budget: z.object({ maxLlmCalls: z.number().int().positive() }),
  /** Модель для оценки условия. */
  model: z.object({ provider: z.string(), id: z.string() }),
});
export type WatchSpec = z.infer<typeof WatchSpec>;

export const WatchStatus = z.enum(["active", "paused", "matched", "expired", "limit", "failed", "cancelled"]);
export type WatchStatus = z.infer<typeof WatchStatus>;

/** Состояние наблюдения для владельца (спека, «Состояние наблюдения доступно владельцу»). */
export interface WatchState {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly status: WatchStatus;
  readonly checks: number;
  readonly llmCalls: number;
  readonly lastCheckAt: string | null;
  readonly expiresAt: string;
  readonly matches: readonly { readonly at: string; readonly evidence: string }[];
}

/** Квоты наблюдений роли (концепт 10.7). На этапе 1 — настройка установки. */
export interface WatchQuotas {
  readonly maxActive: number;
  readonly minInterval: string;
  readonly maxLifetimeDays: number;
  readonly maxLlmCalls: number;
  readonly defaultInterval: string;
}

export const DEFAULT_WATCH_QUOTAS: WatchQuotas = { maxActive: 20, minInterval: "15m", maxLifetimeDays: 90, maxLlmCalls: 50, defaultInterval: "1h" };

/** Аргументы `create_watch`, которые видит пользователь в запросе подтверждения. */
export const CreateWatchInput = z.object({
  url: z.string(),
  condition: z.string().min(1).max(2000),
  interval: Duration.optional(),
  until: z.iso.date().or(z.iso.datetime()).optional(),
  title: z.string().max(200).optional(),
  channel: z.enum(["email", "whatsapp"]).optional(),
  /** Цель другого типа — для явного отказа: на этапе 1 только web. */
  kind: z.string().optional(),
});
export type CreateWatchInput = z.infer<typeof CreateWatchInput>;
