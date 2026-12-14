import {
  computeWeightedTokenUnits,
  type DepartmentQuotaSummary,
  type QuotaExceededDetail,
  type QuotaScope,
  type QuotaTokenBudget,
  type QuotaWeights,
  type QuotaWindowKind,
  type QuotaWindowState,
  type ReportUsageRequest,
  type ReportUsageResponse,
  type UserQuotaSnapshot,
} from "@megabrain/contracts/cortex";
import type { StubConfig } from "./config.js";

interface WindowBucket {
  windowStartSec: number;
  windowEndSec: number;
  used: number;
  bonus: number;
}

interface QuotaCheckResult {
  exhausted: boolean;
  exceeded?: QuotaExceededDetail;
  budget?: QuotaTokenBudget;
}

const WEEK_SEC = 7 * 24 * 3600;

/** In-memory quota ledger for `cortex-stub` supporting session N-hour windows, weekly windows, department ancestors, and idempotent steps. */
export class StubQuotaLedger {
  private readonly windows = new Map<string, WindowBucket>();
  private readonly entries = new Map<string, number>();

  constructor(
    private readonly config: StubConfig,
    private readonly now: () => number,
  ) {}

  private get q() {
    return this.config.quotas;
  }

  private weightsFor(model: { provider: string; id: string }): QuotaWeights {
    const q = this.q;
    const base = q?.weights ?? { input: 0.25, cachedInput: 0.05, output: 1.0 };
    const key = `${model.provider}/${model.id}`;
    const connMult = this.config.llmConnections
      .find((c) => c.id === model.provider)
      ?.models.find((m) => m.id === model.id)?.costMultiplier;
    const mult = q?.modelMultipliers[key] ?? q?.modelMultipliers[model.id] ?? connMult ?? 1.0;
    return {
      input: base.input,
      cachedInput: base.cachedInput,
      output: base.output,
      modelMultiplier: mult,
    };
  }

  private weeklyBounds(nowSec: number): { startSec: number; endSec: number } {
    // ISO Monday 00:00 UTC boundary for deterministic stub tests.
    const d = new Date(nowSec * 1000);
    const day = d.getUTCDay(); // 0=Sun..6=Sat
    const daysSinceMon = (day + 6) % 7;
    const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - daysSinceMon, 0, 0, 0);
    const startSec = Math.floor(monday / 1000);
    return { startSec, endSec: startSec + WEEK_SEC };
  }

  private deptChain(userId: string): { key: string; id: number; name: string; sessionLimit: number | null; weeklyLimit: number | null }[] {
    const q = this.q;
    if (!q) return [];
    const startKey = q.users[userId]?.departmentKey;
    const out: { key: string; id: number; name: string; sessionLimit: number | null; weeklyLimit: number | null }[] = [];
    const seen = new Set<string>();
    let cur = startKey;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const d = q.departments[cur];
      if (!d) break;
      out.push({ key: cur, id: d.id, name: d.name, sessionLimit: d.sessionLimit, weeklyLimit: d.weeklyLimit });
      cur = d.parentId;
    }
    return out;
  }

  private bucketKey(scope: QuotaScope, scopeId: string, window: QuotaWindowKind): string {
    return `${scope}:${scopeId}:${window}`;
  }

  private activeBucket(scope: QuotaScope, scopeId: string, window: QuotaWindowKind, nowSec: number): WindowBucket | undefined {
    const b = this.windows.get(this.bucketKey(scope, scopeId, window));
    if (!b || nowSec >= b.windowEndSec) return undefined;
    return b;
  }

  private toWindowState(
    scope: QuotaScope,
    scopeId: string,
    window: QuotaWindowKind,
    limit: number | null,
    nowSec: number,
  ): QuotaWindowState {
    const active = this.activeBucket(scope, scopeId, window, nowSec);
    const used = active?.used ?? 0;
    const bonus = active?.bonus ?? 0;
    const effectiveLimit = limit === null ? null : limit + bonus;
    const remaining = effectiveLimit === null ? null : Math.max(0, effectiveLimit - used);
    const percent =
      effectiveLimit === null ? null : effectiveLimit === 0 ? 100 : Math.min(100, Math.round((used / effectiveLimit) * 1000) / 10);
    const week = window === "weekly" ? this.weeklyBounds(nowSec) : undefined;
    const windowStartSec = active?.windowStartSec ?? week?.startSec ?? null;
    const resetsAtSec = active?.windowEndSec ?? week?.endSec ?? null;
    return {
      window,
      limit,
      bonus,
      effectiveLimit,
      used,
      remaining,
      percent,
      windowStart: windowStartSec === null ? null : new Date(windowStartSec * 1000).toISOString(),
      resetsAt: resetsAtSec === null ? null : new Date(resetsAtSec * 1000).toISOString(),
      exhausted: remaining !== null && remaining <= 0,
    };
  }

  private chargeWindow(scope: QuotaScope, scopeId: string, window: QuotaWindowKind, units: number, nowSec: number): void {
    const key = this.bucketKey(scope, scopeId, window);
    const cur = this.windows.get(key);
    if (cur && nowSec < cur.windowEndSec) {
      cur.used += units;
      return;
    }
    const q = this.q;
    const sessionSec = (q?.sessionWindowHours ?? 5) * 3600;
    const bounds = window === "session" ? { startSec: nowSec, endSec: nowSec + sessionSec } : this.weeklyBounds(nowSec);
    this.windows.set(key, {
      windowStartSec: bounds.startSec,
      windowEndSec: bounds.endSec,
      used: units,
      bonus: 0,
    });
  }

  check(userId: string, model: { provider: string; id: string }): QuotaCheckResult {
    const q = this.q;
    if (!q) return { exhausted: false };
    const nowSec = this.now();
    const uCfg = q.users[userId];
    const userSessionLim = uCfg?.sessionLimit !== undefined ? uCfg.sessionLimit : q.defaultSessionLimit;
    const userWeeklyLim = uCfg?.weeklyLimit !== undefined ? uCfg.weeklyLimit : q.defaultWeeklyLimit;

    interface Candidate {
      scope: QuotaScope;
      window: QuotaWindowKind;
      state: QuotaWindowState;
      departmentName?: string;
    }
    const candidates: Candidate[] = [];
    const push = (scope: QuotaScope, scopeId: string, window: QuotaWindowKind, limit: number | null, departmentName?: string) => {
      if (limit === null) return;
      const state = this.toWindowState(scope, scopeId, window, limit, nowSec);
      candidates.push({ scope, window, state, ...(departmentName ? { departmentName } : {}) });
    };

    push("user", userId, "session", userSessionLim);
    push("user", userId, "weekly", userWeeklyLim);
    for (const d of this.deptChain(userId)) {
      push("department", d.key, "session", d.sessionLimit, d.name);
      push("department", d.key, "weekly", d.weeklyLimit, d.name);
    }
    push("tenant", "1", "session", q.tenantSessionLimit);
    push("tenant", "1", "weekly", q.tenantWeeklyLimit);

    if (candidates.length === 0) return { exhausted: false };

    const fallbackSessionReset = new Date((nowSec + q.sessionWindowHours * 3600) * 1000).toISOString();
    const exhaustedList = candidates.filter((c) => c.state.exhausted);
    if (exhaustedList.length > 0) {
      exhaustedList.sort((a, b) => Date.parse(b.state.resetsAt ?? fallbackSessionReset) - Date.parse(a.state.resetsAt ?? fallbackSessionReset));
      const pick = exhaustedList[0]!;
      return {
        exhausted: true,
        exceeded: {
          scope: pick.scope,
          window: pick.window,
          limit: pick.state.effectiveLimit ?? 0,
          used: pick.state.used,
          remaining: 0,
          resetsAt: pick.state.resetsAt ?? fallbackSessionReset,
          ...(pick.departmentName ? { departmentName: pick.departmentName } : {}),
        },
      };
    }

    candidates.sort((a, b) => (a.state.remaining ?? Number.MAX_SAFE_INTEGER) - (b.state.remaining ?? Number.MAX_SAFE_INTEGER));
    const limiting = candidates[0]!;
    return {
      exhausted: false,
      budget: {
        remainingUnits: limiting.state.remaining ?? 0,
        limitingScope: limiting.scope,
        limitingWindow: limiting.window,
        resetsAt: limiting.state.resetsAt ?? fallbackSessionReset,
        ...(limiting.departmentName ? { departmentName: limiting.departmentName } : {}),
        weights: this.weightsFor(model),
      },
    };
  }

  recordUsage(runId: string, userId: string, req: ReportUsageRequest): ReportUsageResponse {
    const idempKey = `${runId}::${req.stepId}`;
    const existing = this.entries.get(idempKey);
    if (existing !== undefined) {
      const check = this.check(userId, req.model);
      return {
        unitsCharged: existing,
        exhausted: check.exhausted,
        ...(check.budget ? { quota: check.budget } : {}),
        ...(check.exceeded ? { exceeded: check.exceeded } : {}),
      };
    }
    const weights = this.weightsFor(req.model);
    const units = computeWeightedTokenUnits(req, weights);
    this.entries.set(idempKey, units);
    if (this.q && units > 0) {
      const nowSec = this.now();
      this.chargeWindow("user", userId, "session", units, nowSec);
      this.chargeWindow("user", userId, "weekly", units, nowSec);
      for (const d of this.deptChain(userId)) {
        this.chargeWindow("department", d.key, "session", units, nowSec);
        this.chargeWindow("department", d.key, "weekly", units, nowSec);
      }
      this.chargeWindow("tenant", "1", "session", units, nowSec);
      this.chargeWindow("tenant", "1", "weekly", units, nowSec);
    }
    const check = this.check(userId, req.model);
    return {
      unitsCharged: units,
      exhausted: check.exhausted,
      ...(check.budget ? { quota: check.budget } : {}),
      ...(check.exceeded ? { exceeded: check.exceeded } : {}),
    };
  }

  snapshot(userId: string): UserQuotaSnapshot {
    const q = this.q;
    const nowSec = this.now();
    const uCfg = q?.users[userId];
    const userSessionLim = uCfg?.sessionLimit !== undefined ? uCfg.sessionLimit : (q?.defaultSessionLimit ?? null);
    const userWeeklyLim = uCfg?.weeklyLimit !== undefined ? uCfg.weeklyLimit : (q?.defaultWeeklyLimit ?? null);
    const session = this.toWindowState("user", userId, "session", userSessionLim, nowSec);
    const weekly = this.toWindowState("user", userId, "weekly", userWeeklyLim, nowSec);

    const depts: DepartmentQuotaSummary[] = this.deptChain(userId)
      .filter((d) => d.sessionLimit !== null || d.weeklyLimit !== null)
      .map((d) => ({
        departmentId: d.id,
        departmentName: d.name,
        session: this.toWindowState("department", d.key, "session", d.sessionLimit, nowSec),
        weekly: this.toWindowState("department", d.key, "weekly", d.weeklyLimit, nowSec),
      }));
    const department =
      depts.sort((a, b) => Math.max(b.session.percent ?? -1, b.weekly.percent ?? -1) - Math.max(a.session.percent ?? -1, a.weekly.percent ?? -1))[0] ??
      null;

    const tenant =
      q && (q.tenantSessionLimit !== null || q.tenantWeeklyLimit !== null)
        ? {
            session: this.toWindowState("tenant", "1", "session", q.tenantSessionLimit, nowSec),
            weekly: this.toWindowState("tenant", "1", "weekly", q.tenantWeeklyLimit, nowSec),
          }
        : null;

    const check = this.check(userId, { provider: "", id: "" });
    return {
      sessionWindowHours: q?.sessionWindowHours ?? 5,
      timezone: q?.timezone ?? "UTC",
      session,
      weekly,
      department,
      tenant,
      blocked: check.exhausted,
      blockedBy: check.exceeded ?? null,
    };
  }

  reset(scope?: QuotaScope, scopeId?: string): void {
    if (!scope) {
      this.windows.clear();
      return;
    }
    for (const key of [...this.windows.keys()]) {
      if (scopeId ? key.startsWith(`${scope}:${scopeId}:`) : key.startsWith(`${scope}:`)) {
        this.windows.delete(key);
      }
    }
  }
}
