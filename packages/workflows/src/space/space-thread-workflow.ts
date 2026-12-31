import { threadWindow, type ThreadWindow } from "./thread-window.js";
/**
 * Long-lived shared space thread workflow (collaborative-spaces).
 *
 * Identifier: `thread/{tenant}/{spaceId}/{threadId}`.
 * Ordinary messages publish immediately. A later quiet gap can trigger a read-only orchestrator review.
 * Each selected agent starts an independently authorized farm run streaming to the thread.
 */
import {
  ActivityFailure,
  ApplicationFailure,
  allHandlersFinished,
  CancellationScope,
  condition,
  defineQuery,
  defineUpdate,
  defineSignal,
  getExternalWorkflowHandle,
  isCancellation,
  makeContinueAsNewFunc,
  patched,
  proxyActivities,
  setHandler,
  upsertSearchAttributes,
  uuid4,
  workflowInfo,
} from "@temporalio/workflow";
import { atlas,atlasEmoji,changeReaction,messageAction, quote, quotedText, version } from "../interactions.js";
import { defineSearchAttributeKey, SearchAttributeType } from "@temporalio/common";
import { withAttachments, type AuthorAttribution, type QuotaExceededDetail, type ShownMessage } from "@megabrain/contracts";
import type { Quote, ReactionEmoji, Revision, ThreadDecision, ThreadReview } from "@megabrain/contracts";
import { IDLE_MS, INITIATIVE_PREFIX, reviewWindow, schedule, type Participation } from "./participation.js";
import { QUEUE_ACTIVITY_OPTIONS, toolTaskQueue } from "../agent/dispatch.js";
import { cancelSignal, taskResultSignal, userMessageSignal, wakeSignal, type TaskResult } from "../agent/messages.js";
import type { StreamPublish } from "../agent/types.js";
import type { SummarizeThreadInput, ThreadSummaryMessagePayload } from "../context/summarize-thread-workflow.js";

export interface ThreadMessageInput {
  readonly interactiveAt?: number;
  readonly replyTo?: Quote;
  readonly clientMessageId: string;
  readonly userId: string;
  readonly userName: string;
  readonly text: string;
  readonly attachments?: readonly string[];
  readonly mentions?: readonly string[];
}

export interface ActiveSpaceRun {
  readonly sourceId?:string;
  readonly runId: string;
  readonly userId: string;
  readonly agentId: string;
  readonly agentVersion: number;
  readonly agentTitle: string;
  readonly taskTitle?: string;
  othersJoinedTurn: boolean;
}

export interface SpaceThreadCarried {
  readonly format: 1;
  readonly title: string;
  readonly updatedAt: string;
  readonly nextSeq?: number;
  readonly messages?: readonly ShownMessage[];
  readonly transcriptRef?: string;
  readonly seenMessageIds: readonly string[];
  readonly activeRuns: readonly ActiveSpaceRun[];
  readonly archived?: boolean;
  readonly lastSummarizedSeq?: number;
  readonly participation?: Participation;
}

export interface SpaceThreadInput {
  readonly tenant: string;
  readonly spaceId: string;
  readonly threadId: string;
  readonly title: string;
  readonly createdBy: string;
  readonly carried?: SpaceThreadCarried;
}

export interface SpaceThreadSnapshot {
  readonly hasOlder?: boolean;
  readonly hasNewer?: boolean;
  readonly ready: boolean;
  readonly archived: boolean;
  readonly spaceId: string;
  readonly threadId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly messageCount: number;
  readonly messages: readonly ShownMessage[];
  readonly activeRuns: readonly ActiveSpaceRun[];
}

export interface SpaceThreadResult {
  readonly archived: boolean;
  readonly messageCount: number;
}

export interface SpaceThreadActivities {
  dispatchSpaceAgentRun(input: {
    preferenceTurn?: { at: number; id: string; text: string };
    tenant: string;
    spaceId: string;
    threadId: string;
    threadWorkflowId: string;
    userId: string;
    agentId: string;
    prompt: string;
    taskTitle?: string;
    attachments?: readonly string[];
    clientMessageId: string;
    parallel?: boolean;
    autoTeam?: boolean;
    teamParentRunId?: string;
    verificationOnly?: boolean;
  }): Promise<{ runId: string; agentId: string; agentVersion: number; agentTitle: string }>;
  publishStream(input: StreamPublish): Promise<void>;
  storeTranscript(input: { runId: string; messages: readonly ShownMessage[] }): Promise<string>;
  loadTranscript(input: { ref: string }): Promise<ShownMessage[]>;
  scheduleThreadSummary?(input: SummarizeThreadInput): Promise<void>;
}

export const teamMemberSignal = defineSignal<[ActiveSpaceRun]>("spaceTeamMember");
export const threadMessageSignal = defineSignal<[ThreadMessageInput]>("threadMessage");
export const threadSnapshotQuery = defineQuery<SpaceThreadSnapshot, [window?: ThreadWindow]>("threadSnapshot");

const SA_TENANT_KEY = defineSearchAttributeKey("tenant", SearchAttributeType.KEYWORD);
const SA_OWNER_KEY = defineSearchAttributeKey("owner", SearchAttributeType.KEYWORD);
const SA_KIND_KEY = defineSearchAttributeKey("kind", SearchAttributeType.KEYWORD);
const SA_SPACE_KEY = defineSearchAttributeKey("space", SearchAttributeType.KEYWORD);
const SA_STATUS_KEY = defineSearchAttributeKey("status", SearchAttributeType.KEYWORD);
const INLINE_TRANSCRIPT_BYTES = 256 * 1024;
const SEARCH_INDEX_PATCH = "search-index-v1";
const TOKEN_QUOTAS_PATCH = "token-quotas-v1";
const THREAD_SUMMARY_PATCH = "thread-summary-v1";
const THREAD_SUMMARY_IMMEDIATE_THRESHOLD = 12;
const THREAD_SUMMARY_IDLE_THRESHOLD = 4;
const THREAD_SUMMARY_ARCHIVE_THRESHOLD = 3;
const THREAD_SUMMARY_IDLE_MS = 5 * 60_000;
const THREAD_SUMMARY_MAX_WINDOW_MESSAGES = 40;
const THREAD_SUMMARY_MAX_MSG_CHARS = 1200;

interface ThreadSummarySchedulerActivity {
  scheduleThreadSummary(input: SummarizeThreadInput): Promise<void>;
}

const summaryScheduler = proxyActivities<ThreadSummarySchedulerActivity>({
  startToCloseTimeout: "30 seconds",
  retry: { maximumAttempts: 1 },
  taskQueue: toolTaskQueue("system"),
});

const reviewer = proxyActivities<{ reviewThreadParticipation(input: ThreadReview): Promise<ThreadDecision> }>({
  scheduleToCloseTimeout: "90 seconds",
  startToCloseTimeout: "75 seconds",
  retry: { maximumAttempts: 1 },
  taskQueue: toolTaskQueue("llm"),
});

function extractSpaceQuotaExceeded(e: unknown): QuotaExceededDetail | undefined {
  if (!(e instanceof ActivityFailure) || !(e.cause instanceof ApplicationFailure) || e.cause.type !== "QuotaExceededError") {
    return undefined;
  }
  const detail = e.cause.details?.[0] as Partial<QuotaExceededDetail> | undefined;
  if (
    detail &&
    typeof detail === "object" &&
    (detail.scope === "user" || detail.scope === "department" || detail.scope === "tenant") &&
    (detail.window === "session" || detail.window === "weekly") &&
    typeof detail.resetsAt === "string"
  ) {
    return {
      scope: detail.scope,
      window: detail.window,
      limit: typeof detail.limit === "number" ? detail.limit : 0,
      used: typeof detail.used === "number" ? detail.used : 0,
      remaining: 0,
      resetsAt: detail.resetsAt,
      ...(typeof detail.departmentName === "string" ? { departmentName: detail.departmentName } : {}),
    };
  }
  return {
    scope: "user",
    window: "session",
    limit: 0,
    used: 0,
    remaining: 0,
    resetsAt: new Date(Date.now()).toISOString(),
  };
}

function formatSpaceQuotaMessage(quota: QuotaExceededDetail): string {
  const scopeText =
    quota.scope === "department"
      ? `Исчерпан бюджет токенов отдела${quota.departmentName ? ` «${quota.departmentName}»` : ""}`
      : quota.scope === "tenant"
        ? "Исчерпана квота токенов организации"
        : quota.window === "weekly"
          ? "Исчерпана недельная квота токенов"
          : "Исчерпана сессионная квота токенов";
  return `${scopeText}. Сброс: ${quota.resetsAt}`;
}

/** Typed Temporal search attributes for starting `spaceThreadWorkflow`. */
export function spaceThreadSearchAttributes(tenant: string, spaceId: string, owner: string) {
  return [
    { key: SA_TENANT_KEY, value: tenant },
    { key: SA_OWNER_KEY, value: owner },
    { key: SA_KIND_KEY, value: "space_thread" },
    { key: SA_SPACE_KEY, value: spaceId },
    { key: SA_STATUS_KEY, value: "running" },
  ];
}

const activities = proxyActivities<SpaceThreadActivities>({
  ...QUEUE_ACTIVITY_OPTIONS.system,
  taskQueue: toolTaskQueue("system"),
});

export function spaceThreadWorkflowId(tenant: string, spaceId: string, threadId: string): string {
  return `thread/${tenant}/${spaceId}/${threadId}`;
}

function sizeOf(value: unknown): number {
  return JSON.stringify(value).length;
}

function isRawUserRef(name: string | undefined, id: string | undefined): boolean {
  return !name || name === id || /^user:\d+$/.test(name);
}

function formatThreadPrompt(history: readonly ShownMessage[], latest: ThreadMessageInput): string {
  const knownNames = new Map<string, string>();
  for (const m of history) {
    if (m.author?.kind === "user" && m.author.id && !isRawUserRef(m.author.name, m.author.id)) {
      knownNames.set(m.author.id, m.author.name);
    }
  }
  if (!isRawUserRef(latest.userName, latest.userId)) {
    knownNames.set(latest.userId, latest.userName);
  }
  const recent = history.slice(-20);
  const contextLines = recent.slice(0, -1).map((m) => {
    const who =
      m.author?.kind === "agent" && (m.author.id === "harness" || m.author.name === "harness")
        ? "Атлас"
        : ((m.author?.id ? knownNames.get(m.author.id) : undefined) ?? m.author?.name ?? m.author?.id ?? m.role);
    const files = m.attachments?.length ? ` [вложения: ${m.attachments.join(", ")}]` : "";
    return `[${who}]: ${m.text}${files}`;
  });
  const current = withAttachments(quotedText(latest.text, latest.replyTo), latest.attachments);
  if (contextLines.length === 0) return current;
  const latestLabel = !isRawUserRef(latest.userName, latest.userId)
    ? latest.userName
    : (knownNames.get(latest.userId) ?? latest.userName);
  return `Контекст переписки в треде:\n${contextLines.join("\n")}\n\nТекущий запрос (${latestLabel}):\n${current}`;
}

function extractMentionedUserIds(mentions: readonly string[] | undefined): string[] {
  if (!mentions?.length) return [];
  const out = new Set<string>();
  for (const m of mentions) {
    if (m.startsWith("agent:")) continue;
    if (m.startsWith("user:user:")) out.add(m.slice("user:".length));
    else if (m.startsWith("member:")) out.add(m.slice("member:".length));
    else if (m.startsWith("user:")) out.add(m);
  }
  return [...out];
}

export async function spaceThreadWorkflow(input: SpaceThreadInput): Promise<SpaceThreadResult> {
  const workflowId = workflowInfo().workflowId;
  const c = input.carried;

  let currentTitle=c?.title??input.title;
  let messages: (ShownMessage & { versions?: Revision[] })[] = c?.messages ? [...c.messages] : [];
  let updatedAt = c?.updatedAt ?? new Date(Date.now()).toISOString();
  const seenMessageIds = new Set(c?.seenMessageIds ?? []);
  const activeRuns = new Map<string, ActiveSpaceRun>((c?.activeRuns ?? []).map((r) => [r.runId, { ...r }]));
  let archived = c?.archived ?? false;
  let ready = !c?.transcriptRef;

  const queue: ThreadMessageInput[] = [];
  const results: TaskResult[] = [];
  let cancelled: string | undefined;

  const enqueueMessage=(m:ThreadMessageInput)=>{
    if (archived || cancelled) return;
    if (seenMessageIds.has(m.clientMessageId)) return;
    seenMessageIds.add(m.clientMessageId);
    for (const active of activeRuns.values()) {
      if (active.userId !== m.userId) active.othersJoinedTurn = true;
    }
    queue.push(m);
  };
  setHandler(threadMessageSignal,enqueueMessage);

  setHandler(teamMemberSignal, (run) => {
    if (!archived && !cancelled) activeRuns.set(run.runId, run);
  });

  setHandler(taskResultSignal, (r) => {
    results.push(r);
  });

  setHandler(cancelSignal, ({ reason }) => {
    cancelled = reason ?? "archived";
    archived = true;
  });

  setHandler(wakeSignal, () => undefined);
  const pendingPosts = new Set<string>();
  let closing = false;
  type ThreadAction={expectedTitle:string} & ({op:"rename";title:string}|{op:"archive"}|{op:"post";message:ThreadMessageInput});
  const changeThread=defineUpdate<boolean,[ThreadAction]>("workspaceThreadAction");
  setHandler(changeThread,async (op)=>{
    if (!ready || closing || archived || cancelled!==undefined || op.expectedTitle!==currentTitle) return false;
    if(op.op==="rename"){
      if(!op.title.trim()||op.title.length>200)return false;
      currentTitle=op.title;
      updatedAt=new Date(Date.now()).toISOString();
      return true;
    }
    if(op.op==="archive"){
      archived=true;
      cancelled="archived by member";
      return true;
    }
    if(op.op!=="post"||!op.message.text.trim()||op.message.text.length>2000)return false;
    const id=op.message.clientMessageId;
    if(!messages.some(m=>m.id===id)) enqueueMessage(op.message);
    await condition(()=>messages.some(m=>m.id===id)||archived);
    return messages.some(m=>m.id===id);
  });
  const post = defineUpdate<boolean, [TaskResult]>("postJobResult");
  setHandler(post, async (result) => {
    const id = result.taskId;
    if (!ready || closing || archived || cancelled !== undefined || !/^job-result:[a-f0-9]{32}$/.test(id)
        || result.status !== "completed" || !result.text || result.text.length > 4000) return false;
    if (!pendingPosts.has(id)) {
      if (messages.some(m => m.runId === id)) return true;
      pendingPosts.add(id);
      results.push(result);
    }
    // Ack only after the normal transcript and stream publication have completed.
    await condition(() => !pendingPosts.has(id));
    return true;
  });

  function reaction(at:number,by:{actor:string;name:string},emoji: ReactionEmoji | null){
    const source=messages[at];
    if(!source)return;
    const reactions=changeReaction(source.reactions,by,emoji);
    if(!reactions)return;
    messages[at]={...source,reactions};
    return {type:"message.reactions" as const,spaceId:input.spaceId,threadId:input.threadId,messageId:source.id,reactions};
  }

  setHandler(messageAction, async (req) => {
    const a = req.action;
    if (!("spaceId" in req.target) || req.target.spaceId !== input.spaceId || req.target.threadId !== input.threadId || archived || cancelled)
      return { error: "forbidden" } as const;
    if (!ready || closing) return { error: "busy" } as const;
    const at = messages.findIndex((m) => m.id === a.messageId);
    const row = messages[at];
    if (!row) return { error: "not_found" } as const;
    if (a.op === "history") return { history: [...(row.versions ?? []), version(row)] };
    if ((row.revision ?? 1) !== a.revision) return { error: "conflict" } as const;
    if(a.op==="react"){
      const event=reaction(at,{actor:req.userId,name:req.userName},a.emoji);
      if(event)await activities.publishStream({streamKey:workflowId,events:[event]});
      return {};
    }
    if (a.op === "reply") {
      const clientMessageId = "m-" + uuid4();
      const mentions = new Set(a.mentions);
      if (row.author?.kind === "user" && row.author.id !== req.userId) mentions.add(row.author.id);
      enqueueMessage({
        clientMessageId,
        userId: req.userId,
        userName: req.userName,
        text: a.text,
        replyTo: quote(row),
        ...(a.attachments ? { attachments: a.attachments } : {}),
        mentions: [...mentions],
      });
      return {};
    }
    if (a.op !== "edit" || row.role !== "user" || row.author?.kind !== "user" || row.author.id !== req.userId) return { error: "forbidden" } as const;
    const editedAt = new Date(Date.now()).toISOString();
    const change = { text: a.text, revision: a.revision + 1, editedAt };
    messages[at] = { ...row, ...change, versions: [...(row.versions ?? []), version(row)] };
    if (participation.pending?.directSeq !== undefined && participation.pending.directSeq === row.seq) {
      // Replace the plan so a verdict already in flight cannot land on the edited text.
      schedule(participation, messages, req.userId, Date.now(), true);
    }
    updatedAt = editedAt;
    await activities.publishStream({
      streamKey: workflowId,
      events: [
        {
          type: "thread.message",
          messageId: row.id,
          ...(row.addressedAgentIds ? { addressedAgentIds: row.addressedAgentIds } : {}),
          author: row.author,
          spaceId: input.spaceId,
          threadId: input.threadId,
          seq: row.seq ?? at + 1,
          ...change,
          ...(row.attachments ? { attachments: row.attachments } : {}),
          ...(row.ts ? { ts: row.ts } : {}),
          ...(row.replyTo ? { replyTo: row.replyTo } : {}),
        },
      ],
      threadMeta: { tenant: input.tenant, title: currentTitle },
    });
    return {};
  });

  setHandler(threadSnapshotQuery, (window): SpaceThreadSnapshot => ({
    ready,
    archived,
    spaceId: input.spaceId,
    threadId: input.threadId,
    title: currentTitle,
    updatedAt,
    messageCount: messages.length,
    ...threadWindow(messages, window),
    activeRuns: [...activeRuns.values()],
  }));

  if (c?.transcriptRef) {
    messages = [...(await activities.loadTranscript({ ref: c.transcriptRef })), ...messages];
    ready = true;
  }

  let nextSeq = c?.nextSeq ?? messages.length;
  let lastSummarizedSeq = c?.lastSummarizedSeq ?? 0;
  const threadSummaryEnabled = patched(THREAD_SUMMARY_PATCH);
  const participation: Participation = { ...c?.participation };
  type Pending = NonNullable<Participation["pending"]>;
  const review: { running?: boolean; done?: { plan: Pending; verdict: ThreadDecision } } = {};

  function startReview(plan: Pending) {
    const window = reviewWindow(participation, messages, Date.now());
    review.running = true;
    participation.lastReview = Date.now();
    // Don't block the thread on inference. A new message replaces the exact plan
    // we captured here, so even a late result with the same text is discarded.
    void reviewer.reviewThreadParticipation({
      tenant: input.tenant, spaceId: input.spaceId, threadId: input.threadId,
      userId: plan.userId, stage: plan.stage, ...window,
    }).catch((): ThreadDecision => ({ action: "silent" })).then(verdict => {
      review.running = false;
      review.done = { plan, verdict };
    });
  }

  async function finishReview() {
    const { plan, verdict } = review.done!;
    delete review.done;
    if (participation.pending !== plan || activeRuns.size || queue.length || results.length || archived || cancelled !== undefined) return;
    delete participation.pending;
    if (plan.directSeq !== undefined) {
      if (messages.at(-1)?.seq !== plan.directSeq || participation.muted) return;
      if (verdict.action !== "reply" && !(verdict.action === "react" && verdict.anchor === plan.directSeq)) return;
    }
    if (plan.stage === "pause" && verdict.action === "wait") {
      participation.pending = { stage: "idle", userId: plan.userId, at: Date.parse(updatedAt) + IDLE_MS };
      return;
    }
    if(verdict.action==="react"&&plan.stage==="pause"&&!participation.muted){
      const at=messages.findIndex(m=>m.seq===verdict.anchor&&m.role==="user"&&m.author?.kind==="user");
      const event=reaction(at,atlas,verdict.emoji);
      if(event)await activities.publishStream({streamKey:workflowId,events:[event]});
      return;
    }
    if (!("text" in verdict) || (plan.stage === "idle") !== (verdict.action === "remind")) return;
    const seq = ++nextSeq;
    const id = INITIATIVE_PREFIX + input.threadId.slice(0, 160) + "/" + seq;
    const now = Date.now();
    participation.lastPost = now;
    participation.lastPostSeq = seq;
    updatedAt = new Date(now).toISOString();
    const author = { kind: "agent" as const, id: "harness", name: "Атлас", agentVersion: verdict.version };
    const entry = { author, spaceId: input.spaceId, threadId: input.threadId, text: verdict.text, seq, ts: updatedAt };
    messages.push({ role: "assistant", id, ...entry });
    await activities.publishStream({ streamKey: workflowId,
      events: [{ type: "assistant.message", responseId: id, ...entry }],
      threadMeta: { tenant: input.tenant, title: currentTitle } });
  }

  const maybeScheduleSummary = async (minNewMessages: number): Promise<void> => {
    if (!threadSummaryEnabled) return;
    if (nextSeq - lastSummarizedSeq < minNewMessages) return;
    const windowMsgs: ThreadSummaryMessagePayload[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i]!;
      const seq = m.seq ?? i + 1;
      if (seq <= lastSummarizedSeq) continue;
      const cleanText = m.text.trim();
      if (!cleanText) continue;
      windowMsgs.push({
        id: m.id,
        seq,
        role: m.role,
        authorName: m.author?.name ?? (m.role === "assistant" ? "Агент" : "Пользователь"),
        text: cleanText.length > THREAD_SUMMARY_MAX_MSG_CHARS ? cleanText.slice(0, THREAD_SUMMARY_MAX_MSG_CHARS) : cleanText,
        ts: m.ts ?? updatedAt,
      });
    }
    const capped = windowMsgs.slice(-THREAD_SUMMARY_MAX_WINDOW_MESSAGES);
    if (capped.length === 0) {
      lastSummarizedSeq = nextSeq;
      return;
    }
    const fromSeq = capped[0]!.seq;
    const toSeq = capped[capped.length - 1]!.seq;
    lastSummarizedSeq = toSeq;
    await summaryScheduler
      .scheduleThreadSummary({
        tenant: input.tenant,
        spaceId: input.spaceId,
        threadId: input.threadId,
        threadTitle: input.title,
        fromSeq,
        toSeq,
        messages: capped,
      })
      .catch(() => undefined);
  };

  const needsContinueAsNew = () => {
    const info = workflowInfo();
    return info.continueAsNewSuggested || info.targetWorkerDeploymentVersionChanged;
  };

  for (;;) {
    const hasPendingWork = () => queue.length > 0 || results.length > 0 || cancelled !== undefined || needsContinueAsNew() || !!review.done;
    const plan = !activeRuns.size && !review.running && !archived ? participation.pending : undefined;
    const summarize = threadSummaryEnabled && !activeRuns.size && nextSeq - lastSummarizedSeq >= THREAD_SUMMARY_IDLE_THRESHOLD;
    if (plan || summarize) {
      // Preserve the old summary timer on histories with no participation state.
      const summaryDelay = summarize ? participation.lastReview || plan
        ? Math.max(1, Date.parse(updatedAt) + THREAD_SUMMARY_IDLE_MS - Date.now()) : THREAD_SUMMARY_IDLE_MS : Infinity;
      const reviewDelay = plan ? Math.max(1, plan.at - Date.now()) : Infinity;
      if (!await condition(hasPendingWork, Math.min(summaryDelay, reviewDelay)) && !hasPendingWork()) {
        if (plan && participation.pending === plan && !activeRuns.size && reviewDelay <= summaryDelay) startReview(plan);
        else if (summarize && !activeRuns.size) await maybeScheduleSummary(THREAD_SUMMARY_IDLE_THRESHOLD);
        continue;
      }
    } else {
      await condition(hasPendingWork);
    }
    if (review.done) await finishReview();

    while (queue.length > 0) {
      const msg = queue.shift() as ThreadMessageInput;
      const seq = ++nextSeq;
      const ts = new Date(Date.now()).toISOString();
      updatedAt = ts;
      if (!isRawUserRef(msg.userName, msg.userId)) {
        for (let i = 0; i < messages.length; i++) {
          const prev = messages[i]!;
          if (prev.author?.kind === "user" && prev.author.id === msg.userId && isRawUserRef(prev.author.name, prev.author.id)) {
            messages[i] = { ...prev, author: { ...prev.author, name: msg.userName } };
          }
        }
      }
      const author: AuthorAttribution = { kind: "user", id: msg.userId, name: msg.userName };
      // Preserve explicit recipients from the original signal, including during replay.
      // An unsolicited agent response must never turn the preceding post into a request.
      const requested = [...new Set((msg.mentions ?? [])
        .filter((m) => m.startsWith("agent:") && m.length > 6)
        .map((m) => m.slice(6)))];
      const recipients = requested.length ? { addressedAgentIds: requested } : {};
      const shown: ShownMessage = {
        ...recipients,
        role: "user",
        id: msg.clientMessageId,
        ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
        text: msg.text,
        ...(msg.attachments?.length ? { attachments: [...msg.attachments] } : {}),
        spaceId: input.spaceId,
        threadId: input.threadId,
        author,
        ts,
        seq,
      };
      messages.push(shown);

      await activities.publishStream({
        streamKey: workflowId,
        events: [
          {
            type: "thread.message",
            messageId: msg.clientMessageId,
            ...recipients,
            ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
            spaceId: input.spaceId,
            threadId: input.threadId,
            author,
            text: msg.text,
            ...(msg.attachments?.length ? { attachments: [...msg.attachments] } : {}),
            seq,
            ts,
          },
        ],
        threadMeta: {
          tenant: input.tenant,
          title: currentTitle,
          mentionedUserIds: extractMentionedUserIds(msg.mentions),
          autoReadUserId: msg.userId,
        },
      });

      if (patched("space-participation-v1")) {
        const command = !msg.attachments?.length && !msg.mentions?.length && msg.text.trim().toLowerCase();
        if (command === "/quiet" || command === "/participate") {
          participation.muted = command === "/quiet";
          participation.sinceSeq = seq;
          delete participation.pending;
          continue;
        }
        const direct = msg.replyTo?.agentId === "harness" && patched("atlas-direct-replies-v1");
        if (direct && (requested.length || msg.mentions?.some(m => m.startsWith("team:")))) {
          // An explicitly selected agent already owns this turn.
          delete participation.pending;
        } else {
          schedule(participation, messages, msg.userId, Date.now(), direct);
        }
      }

      const follow = msg.mentions?.find((m) => m.startsWith("team:follow:"));
      if (follow && patched("space-run-follow-v1")) {
        // Never resolve a client-provided ID as a workflow until both thread and initiator match.
        const target = activeRuns.get(follow.slice("team:follow:".length));
        if (target && target.userId === msg.userId && target.agentId !== "harness" &&
            !msg.attachments?.length && !results.some(r => r.taskId === target.runId)) {
          try {
            await getExternalWorkflowHandle(target.runId).signal(userMessageSignal, {
              clientMessageId: msg.clientMessageId, text: "Уточнение автора задачи: " + msg.text,
            });
            continue;
          } catch (e) {
            if (isCancellation(e)) throw e;
          }
        }
        delete participation.pending;
        const text = "Уточнение не доставлено. Проверьте, что ваша задача ещё выполняется.";
        const id = msg.clientMessageId.slice(0, 180) + "#undelivered";
        const author = { kind: "agent" as const, id: "harness", name: "Атлас" };
        const seq = ++nextSeq;
        const ts = new Date(Date.now()).toISOString();
        const entry = { spaceId: input.spaceId, threadId: input.threadId, author, text, seq, ts };
        messages.push({ role: "assistant", id, ...entry });
        await activities.publishStream({ streamKey: workflowId,
          events: [{ type: "assistant.message", responseId: id, ...entry }],
          threadMeta: { tenant: input.tenant, title: currentTitle } });
        continue;
      }
      // Old histories dispatched only the first mention. User mentions never start a run.
      const teamEnabled = (requested.length > 1 || msg.mentions?.includes("team:auto")) && patched("space-agent-teams-v1");
      const autoTeam = teamEnabled && msg.mentions?.includes("team:auto") && requested.length === 1 && requested[0] === "harness";
      const agents = teamEnabled ? requested : requested.slice(0, 1);
      if (!agents.length) continue;
      const prompt = formatThreadPrompt(messages, msg);
      const launches = await Promise.all(agents.map(async (agentId) => {
        try {
          const started = await activities.dispatchSpaceAgentRun({
            tenant: input.tenant,
            spaceId: input.spaceId,
            threadId: input.threadId,
            threadWorkflowId: workflowId,
            ...(msg.interactiveAt && agentId === "harness" && !autoTeam && agents.length === 1
              ? { preferenceTurn: { at: msg.interactiveAt, id: msg.clientMessageId,
                  text: !msg.replyTo && !msg.attachments?.length && msg.text.length <= 600 ? msg.text : "" } } : {}),
            userId: msg.userId,
            agentId,
            prompt,
            taskTitle: msg.text.trim() || (msg.attachments?.length ? msg.attachments.join(", ") : agentId),
            ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
            ...(agents.length > 1 ? { parallel: true } : {}),
            ...(autoTeam ? { autoTeam: true } : {}),
            clientMessageId: msg.clientMessageId,
          });
          activeRuns.set(started.runId, {
            runId: started.runId,
            userId: msg.userId,
            agentId: started.agentId,
            agentVersion: started.agentVersion,
            sourceId:msg.clientMessageId,
            agentTitle: agentId==="harness"?"Атлас":started.agentTitle,
            taskTitle: msg.text.trim().slice(0, 120),
            othersJoinedTurn: false,
          });
        } catch (e) {
          if (isCancellation(e)) throw e;
          return { agentId, error: e };
        }
      }));
      // Publish failures in selection order, keeping a distinct message ID for each denial.
      for (const failure of launches) {
        if (failure) {
          if (!activeRuns.size) delete participation.pending;
          const { agentId, error: e } = failure;
          const suffix = agents.length > 1 ? ":" + agents.indexOf(agentId) : "";
          const qe = extractSpaceQuotaExceeded(e);
          if (qe && patched(TOKEN_QUOTAS_PATCH)) {
            await activities.publishStream({
              streamKey: workflowId,
              events: [
                {
                  type: "quota.exceeded",
                  spaceId: input.spaceId,
                  threadId: input.threadId,
                  quota: qe,
                  message: formatSpaceQuotaMessage(qe),
                },
              ],
            });
            continue;
          }
          const errText = `Не удалось запустить агента ${agentId}: ${e instanceof Error ? e.message : String(e)}`;
          const errAuthor: AuthorAttribution = { kind: "agent", id: agentId, name: agentId };
          const errSeq = ++nextSeq;
          const errTs = new Date(Date.now()).toISOString();
          updatedAt = errTs;
          messages.push({
            role: "assistant",
            id: `${msg.clientMessageId.slice(0, 180)}#err${suffix}`,
            text: errText,
            spaceId: input.spaceId,
            threadId: input.threadId,
            author: errAuthor,
            ts: errTs,
            seq: errSeq,
          });
          await activities.publishStream({
            streamKey: workflowId,
            events: [
              {
                type: "assistant.message",
                responseId: `${workflowId}#err:${msg.clientMessageId}`.slice(0, 190) + suffix,
                spaceId: input.spaceId,
                threadId: input.threadId,
                author: errAuthor,
                text: errText,
                seq: errSeq,
                ts: errTs,
              },
            ],
            threadMeta: {
              tenant: input.tenant,
              title: currentTitle,
            },
          });
        }
      }
    }

    while (results.length > 0) {
      const r = results.shift() as TaskResult;
      const runInfo = activeRuns.get(r.taskId);
      activeRuns.delete(r.taskId);
      if (!pendingPosts.has(r.taskId) && (!runInfo || r.status !== "completed")) delete participation.pending;

      const author: AuthorAttribution = {
        kind: "agent",
        id: r.agentId,
        name: runInfo?.agentTitle ?? r.agentTitle ?? r.agentId,
        ...(runInfo ? { agentVersion: runInfo.agentVersion } : {}),
      };
      const text =
        r.status === "quota_exceeded"
          ? ""
          : r.text || (r.status === "cancelled" ? "Запуск отменён." : r.status === "failed" ? "Не удалось получить ответ модели." : "");
      if (text) {
        const seq = ++nextSeq;
        const ts = new Date(Date.now()).toISOString();
        updatedAt = ts;
        messages.push({
          role: "assistant",
          id: r.taskId,
          text,
          ...(r.citations?.length ? { citations: [...r.citations] } : {}),
          spaceId: input.spaceId,
          threadId: input.threadId,
          runId: r.taskId,
          author,
          ts,
          seq,
        });
        if (!pendingPosts.has(r.taskId) && participation.pending) schedule(participation, messages, participation.pending.userId, Date.now());
        const emoji=atlasEmoji(text);
        const sourceId=runInfo?.sourceId;
        const event=sourceId&&emoji&&r.status==="completed"&&runInfo.agentId==="harness"&&!participation.muted&&patched("atlas-reactions-v1")
          ? reaction(messages.findIndex(m=>m.id===sourceId&&m.role==="user"&&!m.editedAt),atlas,emoji):undefined;
        await activities.publishStream({
          streamKey: workflowId,
          events: [
            ...(event?[event]:[]),
            {
              type: "assistant.message",
              responseId: `${workflowId}#task:${r.taskId}`,
              spaceId: input.spaceId,
              threadId: input.threadId,
              runId: r.taskId,
              author,
              text,
              ...(r.citations?.length ? { citations: [...r.citations] } : {}),
              seq,
              ts,
            },
          ],
          threadMeta: {
            tenant: input.tenant,
            title: currentTitle,
          },
        });
      }
      pendingPosts.delete(r.taskId);
    }

    if (threadSummaryEnabled && nextSeq - lastSummarizedSeq >= THREAD_SUMMARY_IMMEDIATE_THRESHOLD) {
      await maybeScheduleSummary(THREAD_SUMMARY_IMMEDIATE_THRESHOLD);
    }

    if (cancelled !== undefined) {
      if (pendingPosts.size) continue;
      archived = true;
      upsertSearchAttributes([{ key: SA_STATUS_KEY, value: "archived" }]);
      await CancellationScope.nonCancellable(async () => {
        if (threadSummaryEnabled) {
          await maybeScheduleSummary(THREAD_SUMMARY_ARCHIVE_THRESHOLD);
        }
        if (patched(SEARCH_INDEX_PATCH)) {
          await activities
            .publishStream({
              streamKey: workflowId,
              events: [],
              archiveThread: { tenant: input.tenant, spaceId: input.spaceId, threadId: input.threadId },
            })
            .catch(() => undefined);
        }
        for (const runId of activeRuns.keys()) {
          await getExternalWorkflowHandle(runId)
            .signal(cancelSignal, { reason: cancelled ?? "space archived" })
            .catch(() => undefined);
        }
      });
      await condition(allHandlersFinished);
      return { archived: true, messageCount: messages.length };
    }

    if (queue.length === 0 && results.length === 0 && needsContinueAsNew()) {
      closing = true;
      await condition(allHandlersFinished);
      // Preserve the pre-upgrade command sequence when replaying a completed rollover.
      const measured = patched("thread-addressed-agents-v1")
        ? messages
        : messages.map(({ addressedAgentIds, ...row }) => row);
      const inline = sizeOf(measured) <= INLINE_TRANSCRIPT_BYTES;
      const transcriptRef = inline ? undefined : await activities.storeTranscript({ runId: `${input.spaceId}/${input.threadId}`, messages });
      const carried: SpaceThreadCarried = {
        format: 1,
        title: currentTitle,
        updatedAt,
        nextSeq,
        ...(inline ? { messages } : { transcriptRef: transcriptRef as string }),
        seenMessageIds: [...seenMessageIds].slice(-500),
        activeRuns: [...activeRuns.values()],
        archived,
        ...(Object.keys(participation).length ? { participation } : {}),
        ...(lastSummarizedSeq > 0 ? { lastSummarizedSeq } : {}),
      };
      const next = makeContinueAsNewFunc<typeof spaceThreadWorkflow>(
        workflowInfo().targetWorkerDeploymentVersionChanged ? { initialVersioningBehavior: "AUTO_UPGRADE" } : {},
      );
      return next({ ...input, carried });
    }
  }
}
