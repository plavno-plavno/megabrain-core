import { z } from "zod";

/** Scope of a token quota window (tenant-wide, department tree node, or individual user). */
export const QuotaScope = z.enum(["user", "department", "tenant"]);
export type QuotaScope = z.infer<typeof QuotaScope>;

/** Quota window type: lazy N-hour session window (Claude-style) or calendar weekly cap. */
export const QuotaWindowKind = z.enum(["session", "weekly"]);
export type QuotaWindowKind = z.infer<typeof QuotaWindowKind>;

/** Token weighting coefficients and model cost multiplier for computing weighted token units. */
export const QuotaWeights = z.object({
  input: z.number().nonnegative().max(100),
  cachedInput: z.number().nonnegative().max(100),
  output: z.number().nonnegative().max(100),
  modelMultiplier: z.number().positive().max(100),
});
export type QuotaWeights = z.infer<typeof QuotaWeights>;

/** Optional quota budget embedded into a capability JWT for local fail-safe enforcement in runtime. */
export const QuotaTokenBudget = z.object({
  remainingUnits: z.number().int().nonnegative(),
  limitingScope: QuotaScope,
  limitingWindow: QuotaWindowKind,
  resetsAt: z.iso.datetime(),
  departmentName: z.string().min(1).max(200).optional(),
  weights: QuotaWeights,
});
export type QuotaTokenBudget = z.infer<typeof QuotaTokenBudget>;

/** Structured hard-stop payload returned on 429 `quota_exceeded` and emitted in `quota.exceeded` stream events. */
export const QuotaExceededDetail = z.object({
  scope: QuotaScope,
  window: QuotaWindowKind,
  limit: z.number().int().nonnegative(),
  used: z.number().int().nonnegative(),
  remaining: z.literal(0),
  resetsAt: z.iso.datetime(),
  departmentName: z.string().min(1).max(200).optional(),
});
export type QuotaExceededDetail = z.infer<typeof QuotaExceededDetail>;

/** Status of a single quota window (session or weekly) returned to clients and admin UI. */
export const QuotaWindowState = z.object({
  window: QuotaWindowKind,
  limit: z.number().int().nonnegative().nullable(),
  bonus: z.number().int().nonnegative().default(0),
  effectiveLimit: z.number().int().nonnegative().nullable(),
  used: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative().nullable(),
  percent: z.number().min(0).max(100).nullable(),
  windowStart: z.iso.datetime().nullable(),
  resetsAt: z.iso.datetime().nullable(),
  exhausted: z.boolean(),
});
export type QuotaWindowState = z.infer<typeof QuotaWindowState>;

/** Most constrained department budget along a user's department ancestor chain. */
export const DepartmentQuotaSummary = z.object({
  departmentId: z.number().int().positive(),
  departmentName: z.string().min(1).max(200),
  session: QuotaWindowState,
  weekly: QuotaWindowState,
});
export type DepartmentQuotaSummary = z.infer<typeof DepartmentQuotaSummary>;

/** `GET /api/v1/me/quotas` — user-facing snapshot of session, weekly, department, and tenant quota state. */
export const UserQuotaSnapshot = z.object({
  sessionWindowHours: z.number().int().min(1).max(72),
  timezone: z.string().min(1).max(64),
  session: QuotaWindowState,
  weekly: QuotaWindowState,
  department: DepartmentQuotaSummary.nullable(),
  tenant: z
    .object({
      session: QuotaWindowState,
      weekly: QuotaWindowState,
    })
    .nullable(),
  blocked: z.boolean(),
  blockedBy: QuotaExceededDetail.nullable(),
});
export type UserQuotaSnapshot = z.infer<typeof UserQuotaSnapshot>;

/**
 * Deterministic weighted token units calculation shared across cortex and core:
 * `ceil((max(0, input - cachedInput) * inputWeight + cachedInput * cachedInputWeight + output * outputWeight) * modelMultiplier)`.
 */
export function computeWeightedTokenUnits(
  usage: { readonly inputTokens: number; readonly cachedInputTokens?: number; readonly outputTokens: number },
  weights: QuotaWeights,
): number {
  const input = Math.max(0, usage.inputTokens);
  const cached = Math.max(0, usage.cachedInputTokens ?? 0);
  const uncached = Math.max(0, input - cached);
  const output = Math.max(0, usage.outputTokens);
  const raw = uncached * weights.input + cached * weights.cachedInput + output * weights.output;
  if (raw <= 0) return 0;
  return Math.ceil(raw * weights.modelMultiplier);
}
