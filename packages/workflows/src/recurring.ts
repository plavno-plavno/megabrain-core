import {
  condition,
  defineQuery,
  defineSignal,
  getExternalWorkflowHandle,
  makeContinueAsNewFunc,
  patched,
  proxyActivities,
  setHandler,
  workflowInfo,
  log,
} from "@temporalio/workflow";
import type { RecurringActivities, TaskCheck, TaskPlan, TaskReport } from "@megabrain/contracts";
import { cancelSignal, wakeSignal, permissionsChangedSignal } from "./agent/messages.js";

const event = defineSignal<[string]>("taskEvent");
const tick = defineSignal<[string]>("calendarTick");
const control = defineSignal<["approve" | "pause" | "resume" | "restart" | "cancel" | "reschedule", number, number?]>("taskControl");
const query = defineQuery<TaskReport>("taskReport");

export async function calendarTickWorkflow(id: string): Promise<void> {
  await getExternalWorkflowHandle(id).signal(tick, workflowInfo().workflowId);
}

interface State {
  report: TaskReport;
  previous?: string;
  readFailures?: number;
  pending?: string;
  approved?: string;
  events: string[];
  due: boolean;
  lastEvent?: number;
}

export async function recurringTaskWorkflow(plan: TaskPlan, carried?: State): Promise<TaskReport> {
  const { id, tenant, owner, spaceId, agentId, context, trigger, title, mode, source, expiresAt, action } = plan;
  const queue = workflowInfo().taskQueue + "-recurring";
  const ops = proxyActivities<RecurringActivities>({ taskQueue: queue, startToCloseTimeout: "30s", retry: { maximumInterval: "30s" } });
  // Never invisibly retry model calls or writes on an ambiguous activity timeout.
  const execution = proxyActivities<RecurringActivities>({
    taskQueue: queue,
    startToCloseTimeout: "3m",
    scheduleToCloseTimeout: "4m",
    retry: { maximumAttempts: 1 },
  });
  const s: State = carried ?? {
    events: [],
    due: false,
    report: {
      id,
      tenant,
      owner,
      agentId,
      ...(plan.routing ? { routing: plan.routing, threadId: plan.threadId } : {}),
      ...(plan.routing || plan.executor ? { executorVersion: plan.version } : {}),
      title,
      context,
      spaceId,
      source,
      mode,
      trigger,
      expiresAt,
      contextId:
        context === "space" ? spaceId : context === "thread" ? plan.threadId : context === "dialog" ? plan.conversationId : undefined,
      action: action.kind,
      aggregate: plan.aggregate,
      predicate: plan.filter?.op,
      maxCalls: action.kind === "analyze" ? action.maxCalls : 0,
      revision: 0,
      checks: 0,
      calls: 0,
      tokens: 0,
      matches: 0,
      skipped: 0,
      status: "waiting",
      nextAt: trigger.kind === "at" ? Date.parse(trigger.at) : trigger.kind === "daily" || trigger.kind === "cron" ? undefined : Date.now(),
    },
  };
  const r = s.report;
  const end = Date.parse(expiresAt);
  let cancelled = false;
  let paused = r.status === "paused";
  let retry = false;
  let changed = true;
  let calendar = (trigger.kind === "daily" || trigger.kind === "cron") && !carried;
  const startRevision = r.revision;
  setHandler(query, () => r);
  setHandler(cancelSignal, () => {
    cancelled = true;
  });
  setHandler(permissionsChangedSignal, () => {
    // An approval preview can outlive the grant that provided its value.
    if (!r.approval && !s.approved) return;
    r.approval = undefined;
    s.approved = undefined;
    s.due = true;
    changed = true;
  });
  setHandler(wakeSignal, () => undefined);
  setHandler(control, (cmd, revision, minutes) => {
    if (cmd === "cancel" && revision === r.revision) {
      cancelled = true;
      return;
    }
    if (revision !== r.revision || changed) return;
    if (cmd === "reschedule") {
      if (
        trigger.kind !== "interval" ||
        !["waiting", "paused"].includes(r.status) ||
        minutes === undefined ||
        !Number.isSafeInteger(minutes) ||
        minutes < 5 ||
        minutes > 43200
      )
        return;
      const next = Date.now() + minutes * 60000;
      if (next >= end) return;
      trigger.everyMinutes = minutes;
      r.trigger = { ...trigger };
      r.nextAt = next;
    } else if (cmd === "approve" && r.approval) {
      s.approved = r.approval.hash;
      s.lastEvent = undefined;
      r.approval = undefined;
      s.due = true;
    } else if (cmd === "restart" && r.status === "failed") retry = true;
    else if (cmd === "pause" && r.status === "waiting") paused = true;
    else if (cmd === "resume" && paused) paused = false;
    else return;
    changed = true;
  });
  const receive = (key: string) => {
    if (!key || key.length > 256 || s.events.includes(key) || paused || r.fault || r.approval) return;
    s.events = [...s.events.slice(-99), key];
    s.due = true;
  };
  setHandler(event, (key) => {
    if (trigger.kind === "event") receive(key);
  });
  setHandler(tick, (key) => {
    if (trigger.kind === "daily" || trigger.kind === "cron") receive(key);
  });

  const publish = async (status: TaskReport["status"]) => {
    changed = false;
    r.status = status;
    r.revision++;
    await ops.recordTask(r);
  };
  while (!cancelled && Date.now() < end) {
    if (retry) {
      retry = false;
      s.lastEvent = undefined;
      if (r.fault === "schedule") calendar = true;
      else s.due = true;
      r.fault = undefined;
    }
    if (calendar) {
      calendar = false;
      try {
        r.nextAt = await execution.taskCalendar(plan, false);
      } catch {
        r.fault = "schedule";
      }
      if (cancelled || Date.now() >= end) break;
    }
    if (changed) {
      await publish(r.fault ? "failed" : r.approval ? "waiting_approval" : paused ? "paused" : "waiting");
      if (changed || cancelled) continue;
    }
    const info = workflowInfo();
    if (r.revision - startRevision >= 400 || info.continueAsNewSuggested || info.targetWorkerDeploymentVersionChanged) {
      return makeContinueAsNewFunc<typeof recurringTaskWorkflow>(
        info.targetWorkerDeploymentVersionChanged ? { initialVersioningBehavior: "AUTO_UPGRADE" } : {},
      )(plan, s);
    }
    const now = Date.now();
    // Event bursts are coalesced: the source is always re-read. The daily timer backs up a missing signal.
    const deadline = trigger.kind === "daily" || trigger.kind === "cron" ? (r.nextAt ?? end) + 120000 : (r.nextAt ?? end);
    const throttle = trigger.kind === "event" && s.lastEvent ? s.lastEvent + 30000 : 0;
    const blocked = paused || !!r.fault || !!r.approval;
    const wakeAt = blocked ? end : Math.min(end, Math.max(throttle, s.due ? now : deadline));
    if (now < wakeAt) {
      const alreadyDue = s.due;
      await condition(
        () => cancelled || changed || (!blocked && !alreadyDue && s.due) || workflowInfo().targetWorkerDeploymentVersionChanged,
        expiresAt.startsWith("9999-") ? Math.min(7 * 86400000, wakeAt - now) : wakeAt - now,
      );
      continue;
    }
    s.due = false;
    if (!s.pending) {
      if (r.steps) r.steps = undefined;
      r.checks++;
      r.lastAt = now;
      // The initial snapshot is not an incoming event. Limit bursts only after
      // the first wake-up, preserving the timer history of existing executions.
      if (trigger.kind !== "event" || r.checks > 1 || !patched("task-first-event-v1")) s.lastEvent = now;
    }
    await publish("running");
    if (cancelled || Date.now() >= end) break;
    if (!s.pending) {
      let result: TaskCheck;
      try {
        result = await execution.checkTask({ plan, check: r.checks, calls: r.calls, previous: s.previous, approved: s.approved });
      } catch {
        result = { fault: "runtime", calls: action.kind === "analyze" ? (action.review ? 2 : 1) : 0 };
      }
      s.approved = undefined;
      if (action.kind === "analyze" && (action.review || action.additionalSource)) r.steps = result.steps;
      r.approval = result.approval;
      r.calls += result.calls ?? 0;
      r.tokens += result.tokens ?? 0;
      r.fault = result.fault;
      if (
        r.fault === "source" &&
        plan.source &&
        plan.bindingHash &&
        trigger.kind === "interval" &&
        ["web.api", "web.page", "web.search", "telegram", "context"].includes(plan.source.name) &&
        (s.readFailures ?? 0) < 2
      ) {
        s.readFailures = (s.readFailures ?? 0) + 1;
        r.fault = undefined;
        r.nextAt = Date.now() + trigger.everyMinutes * 60000;
        changed = true;
        continue;
      }
      if (!r.fault) {
        s.readFailures = 0;
        s.previous = result.hash;
        if (result.skipped) r.skipped++;
        s.pending = result.message;
      }
    }
    if (cancelled) break;
    if (s.pending && !r.fault) {
      try {
        await execution.deliverTask({ plan, check: r.checks, message: s.pending });
        r.matches++;
        s.pending = undefined;
        if (plan.finish === "first") {
          await publish("completed");
          break;
        }
      } catch {
        r.fault = "delivery";
      }
    }
    changed = true;
    if (r.fault) continue;
    if (trigger.kind === "daily" || trigger.kind === "cron") calendar = true;
    else if (trigger.kind === "at") {
      await publish("completed");
      break;
    } else r.nextAt = Date.now() + (trigger.kind === "event" ? trigger.fallbackMinutes : trigger.everyMinutes) * 60000;
  }
  r.approval = undefined;
  if (r.status !== "completed") await publish(cancelled ? "cancelled" : "expired");
  if (trigger.kind === "daily" || trigger.kind === "cron") {
    try {
      await execution.taskCalendar(plan, true);
    } catch {
      log.warn("calendar cleanup failed", { taskId: id });
    }
  }
  return r;
}
