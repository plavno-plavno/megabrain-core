/**
 * Watch (spec `watches`; concept 10.4, 10.5; design, decision 11). Between checks, the workflow sleeps on a durable timer
 * without occupying a worker; the model is called only when the normalized content hash changes.
 */
import {
  allHandlersFinished,
  condition,
  defineQuery,
  log,
  defineSignal,
  makeContinueAsNewFunc,
  patched,
  proxyActivities,
  setHandler,
  upsertSearchAttributes,
  workflowInfo,
} from "@temporalio/workflow";
import { defineSearchAttributeKey, SearchAttributeType } from "@temporalio/common";
import type { AgentEvent, WatchSpec, WatchState, WatchStatus, StreamEventDraft } from "@megabrain/contracts";
import { agentEventId, durationToMs } from "@megabrain/contracts";
import { QUEUE_ACTIVITY_OPTIONS, toolTaskQueue } from "../agent/dispatch.js";
import { cancelSignal, wakeSignal } from "../agent/messages.js";

export const pauseWatchSignal = defineSignal("pause");
export const resumeWatchSignal = defineSignal("resume");
export const watchStateQuery = defineQuery<WatchState>("watchState");

export interface WatchActivities {
  checkWatchTarget(input: {
    watchId: string;
    url: string;
    chat?: { tenant: string; owner: string; scope: string };
    check: number;
  }): Promise<{ ok: boolean; hash?: string; ref?: string; error?: string; retryAfterMs?: number }>;
  evaluateWatchCondition(input: {
    condition: string;
    ref: string;
    model: { provider: string; id: string };
  }): Promise<{ matched: boolean; evidence: string }>;
}
export interface NotifyActivities {
  notifyOwner(input: { tenant: string; userId: string; notificationId: string; title: string; body: string; channel?: "email" | "whatsapp" }): Promise<{ delivered: string }>;
}
interface StreamActivities {
  publishStream(input: { streamKey: string; events: readonly StreamEventDraft[]; agentEvents?: readonly AgentEvent[] }): Promise<void>;
}

const web = proxyActivities<Pick<WatchActivities, "checkWatchTarget">>({ ...QUEUE_ACTIVITY_OPTIONS["web-fetch"], taskQueue: toolTaskQueue("web-fetch"), retry: { maximumAttempts: 2 } });
const llm = proxyActivities<Pick<WatchActivities, "evaluateWatchCondition">>({ ...QUEUE_ACTIVITY_OPTIONS.llm, taskQueue: toolTaskQueue("llm") });
const notify = proxyActivities<NotifyActivities>({ ...QUEUE_ACTIVITY_OPTIONS.notify, taskQueue: toolTaskQueue("notify") });
const system = proxyActivities<StreamActivities>({ ...QUEUE_ACTIVITY_OPTIONS.system, taskQueue: toolTaskQueue("system") });

export interface WatchCarried {
  readonly format: 1;
  readonly checks: number;
  readonly errors: number;
  readonly llmCalls: number;
  readonly lastHash: string | null;
  readonly lastCheckAt: string | null;
  readonly matches: readonly { at: string; evidence: string }[];
  readonly paused: boolean;
  readonly cooldownUntil: number | null;
}

export interface WatchInput {
  readonly spec: WatchSpec;
  readonly carried?: WatchCarried;
}

/** Checks per execution run; beyond this, Continue-As-New (concept: `checks % 500`). */
const CHECKS_PER_RUN = 500;
const SA_STATUS_PATCH = "observability-sa-status";
const SA_STATUS_KEY = defineSearchAttributeKey("status", SearchAttributeType.KEYWORD);

export async function watchWorkflow(input: WatchInput): Promise<WatchState> {
  const { spec } = input;
  const c = input.carried;
  let checks = c?.checks ?? 0;
  let errors = c?.errors ?? 0;
  let llmCalls = c?.llmCalls ?? 0;
  let lastHash = c?.lastHash ?? null;
  let lastCheckAt = c?.lastCheckAt ?? null;
  const matches = [...(c?.matches ?? [])];
  let paused = c?.paused ?? false;
  let cooldownUntil = c?.cooldownUntil ?? null;
  let cancelled = false;
  let status: WatchStatus = paused ? "paused" : "active";
  let lastSearchStatus: string | undefined;
  const setStatus = (next: WatchStatus): void => {
    status = next;
    if (patched(SA_STATUS_PATCH) && lastSearchStatus !== next) {
      lastSearchStatus = next;
      upsertSearchAttributes([{ key: SA_STATUS_KEY, value: next }]);
    }
  };
  const checksAtStart = checks;
  const harness = `harness/${spec.owner.tenant}/${spec.owner.userId}`;

  const state = (): WatchState => ({
    id: spec.id,
    title: spec.title,
    url: spec.target.url,
    status,
    checks,
    llmCalls,
    lastCheckAt,
    expiresAt: spec.exit.expiresAt,
    matches,
  });
  setHandler(watchStateQuery, state);
  setHandler(cancelSignal, () => {
    cancelled = true;
  });
  setHandler(pauseWatchSignal, () => {
    paused = true;
    setStatus("paused");
  });
  setHandler(resumeWatchSignal, () => {
    paused = false;
    setStatus("active");
  });
  setHandler(wakeSignal, () => undefined);

  // mb.agent.events events are sent along with task.update (spec `agent-events`); id is deterministic.
  let eventSeq = 0;
  let agentEvents: AgentEvent[] = [];
  type WatchEventBody<T> = T extends unknown ? Omit<T, "schema" | "id" | "time" | "tenant" | "user" | "agent" | "watchId"> : never;
  const emit = (e: WatchEventBody<Extract<AgentEvent, { watchId: string }>>): void => {
    eventSeq += 1;
    agentEvents.push({
      schema: 1,
      id: agentEventId(spec.id, workflowInfo().runId, eventSeq),
      time: new Date(Date.now()).toISOString(),
      tenant: spec.owner.tenant,
      user: spec.owner.userId,
      agent: { id: "watch", version: 1 },
      watchId: spec.id,
      ...e,
    } as AgentEvent);
  };
  const update = async (s: WatchStatus, summary?: string) => {
    const batch = agentEvents;
    agentEvents = [];
    await system.publishStream({
      ...(batch.length > 0 ? { agentEvents: batch } : {}),
      streamKey: harness,
      events: [{ type: "task.update", taskId: spec.id, kind: "watch", title: spec.title, status: s === "active" ? "running" : s === "paused" ? "paused" : s === "matched" ? "completed" : s === "cancelled" ? "cancelled" : s === "expired" ? "expired" : "failed", ...(summary ? { summary } : {}) }],
    });
  };
  /** Notification delivery failure does not alter the watch outcome: it is recorded, and the outcome is visible in the client (spec `notifications`). */
  const sendNotification = async (notificationId: string, body: string): Promise<void> => {
    try {
      await notify.notifyOwner({ tenant: spec.owner.tenant, userId: spec.owner.userId, notificationId, title: spec.title, body, ...(spec.onMatch.channel ? { channel: spec.onMatch.channel } : {}) });
    } catch (e) {
      log.warn("notification delivery failed", { watchId: spec.id, notificationId, error: e instanceof Error ? e.message : String(e) });
    }
  };
  const REASON: Record<string, "fired" | "expired" | "max_checks" | "errors" | "cancelled"> = { matched: "fired", expired: "expired", limit: "max_checks", failed: "errors", cancelled: "cancelled" };
  const finish = async (s: WatchStatus, message?: string): Promise<WatchState> => {
    setStatus(s);
    emit({ type: "watch.completed", reason: REASON[s] ?? "cancelled", checks });
    if (message) await sendNotification(`${spec.id}#${s}`, message);
    await update(s, message);
    return state();
  };

  if (!c) {
    emit({ type: "watch.created", expiresAt: spec.exit.expiresAt });
    await update("active");
  }

  for (;;) {
    if (cancelled) return finish("cancelled");
    if (Date.now() >= Date.parse(spec.exit.expiresAt)) return finish("expired", "Наблюдение завершено: срок истёк, условие не наступило.");
    if (spec.exit.maxChecks !== undefined && checks >= spec.exit.maxChecks) return finish("limit");
    await condition(() => !paused || cancelled);
    if (cancelled) continue;

    let snap: Awaited<ReturnType<WatchActivities["checkWatchTarget"]>>;
    try {
      snap = await web.checkWatchTarget({
        watchId: spec.id,
        url: spec.target.url,
        ...(spec.target.kind === "external_chat" ? { chat: { tenant: spec.owner.tenant, owner: spec.owner.userId, scope: spec.target.scope } } : {}),
        check: checks + 1,
      });
    } catch (e) {
      // Failure of the activity itself (timeout, worker unavailable) is a check error, not the end of the watch.
      snap = { ok: false, error: e instanceof Error ? e.message : "check failed" };
    }
    if (snap.retryAfterMs !== undefined) {
      // Shared domain rate limit: check is deferred and counts as neither a check nor an error.
      await condition(() => cancelled, Math.max(1_000, snap.retryAfterMs + Math.floor(Math.random() * 5_000)));
      continue;
    }
    checks += 1;
    lastCheckAt = new Date(Date.now()).toISOString();
    if (!snap.ok) {
      errors += 1;
      if (errors >= spec.exit.maxConsecutiveErrors) return finish("failed", `Наблюдение остановлено: страница недоступна (${snap.error ?? "ошибка"}).`);
    } else {
      errors = 0;
      if (snap.hash !== lastHash && (cooldownUntil === null || Date.now() >= cooldownUntil)) {
        lastHash = snap.hash ?? null;
        if (llmCalls >= spec.budget.maxLlmCalls) return finish("limit", "Наблюдение остановлено: исчерпан бюджет проверок моделью.");
        llmCalls += 1;
        const verdict = await llm.evaluateWatchCondition({ condition: spec.condition, ref: snap.ref as string, model: spec.model });
        if (verdict.matched) {
          const at = new Date(Date.now()).toISOString();
          matches.push({ at, evidence: verdict.evidence });
          emit({ type: "watch.fired", check: checks });
          if (spec.onMatch.then === "stop") return finish("matched", `Условие выполнено: ${verdict.evidence}`);
          await sendNotification(`${spec.id}#match-${matches.length}`, `Условие выполнено: ${verdict.evidence}`);
          cooldownUntil = Date.now() + durationToMs(spec.onMatch.then.continueWithCooldown);
          await update("active", `Условие выполнено: ${verdict.evidence}`);
        }
      }
    }

    // Durable timer with jitter: resources are not held, and checks across different watches do not align in time.
    const interval = durationToMs(spec.schedule.interval);
    const jitter = spec.schedule.jitter ? Math.floor(Math.random() * durationToMs(spec.schedule.jitter)) : 0;
    const wakeAt = Math.min(Date.now() + interval + jitter, Date.parse(spec.exit.expiresAt));
    await condition(() => cancelled || workflowInfo().targetWorkerDeploymentVersionChanged, Math.max(1, wakeAt - Date.now()));

    const info = workflowInfo();
    if (checks - checksAtStart >= CHECKS_PER_RUN || info.continueAsNewSuggested || info.targetWorkerDeploymentVersionChanged) {
      await condition(allHandlersFinished);
      const carried: WatchCarried = { format: 1, checks, errors, llmCalls, lastHash, lastCheckAt, matches: matches.slice(-20), paused, cooldownUntil };
      return makeContinueAsNewFunc<typeof watchWorkflow>(info.targetWorkerDeploymentVersionChanged ? { initialVersioningBehavior: "AUTO_UPGRADE" } : {})({ spec, carried });
    }
  }
}
