/**
 * Watches (`watches` spec; concept 10). Targets are web pages or explicitly authorized Telegram sources.
 */
import { z } from "zod";
import { Duration } from "./agent-spec.js";

export const ChatWatchUrl = z.string().regex(/^telegram:\/\/source\/[0-9a-f-]{36}$/);
export const WatchTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("external_chat"), url: ChatWatchUrl, scope: z.string().min(1) }),
  z.object({ kind: z.literal("web"), url: z.url({ protocol: /^https?$/ }) }),
]);

export const WatchSpec = z.object({
  /** Matches the workflow ID: `watch/{tenant}/{id}`. */
  id: z.string().regex(/^watch\/[^/]+\/[A-Za-z0-9_-]+$/),
  owner: z.object({ tenant: z.string().min(1), userId: z.string().min(1) }),
  title: z.string().min(1).max(200),
  target: WatchTarget,
  schedule: z.object({ interval: Duration, jitter: Duration.optional() }),
  /** Natural-language condition — evaluated by the model. */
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
  /** Model for evaluating the condition. */
  model: z.object({ provider: z.string(), id: z.string() }),
});
export type WatchSpec = z.infer<typeof WatchSpec>;

export const WatchStatus = z.enum(["active", "paused", "matched", "expired", "limit", "failed", "cancelled"]);
export type WatchStatus = z.infer<typeof WatchStatus>;

/** Watch state for the owner (spec, "Watch State Accessible to Owner"). */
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

/** Role watch quotas (concept 10.7). In stage 1 — installation setting. */
export interface WatchQuotas {
  readonly maxActive: number;
  readonly minInterval: string;
  readonly maxLifetimeDays: number;
  readonly maxLlmCalls: number;
  readonly defaultInterval: string;
}

export const DEFAULT_WATCH_QUOTAS: WatchQuotas = {
  maxActive: 20,
  minInterval: "15m",
  maxLifetimeDays: 90,
  maxLlmCalls: 50,
  defaultInterval: "1h",
};

/** `create_watch` arguments shown to the user in the confirmation request. */
export const CreateWatchInput = z.object({
  url: z.string(),
  condition: z.string().min(1).max(2000),
  interval: Duration.optional(),
  until: z.iso.date().or(z.iso.datetime()).optional(),
  title: z.string().max(200).optional(),
  channel: z.enum(["email", "whatsapp"]).optional(),
  /** When specified, the target kind must match the URL. */
  kind: z.string().optional(),
});
export type CreateWatchInput = z.infer<typeof CreateWatchInput>;
