import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ApplicationFailure, defineSearchAttributeKey, SearchAttributeType } from "@temporalio/common";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import type { QuotaExceededDetail, ShownMessage, ThreadDecision, ThreadReview } from "@megabrain/contracts";
import { describe, expect, it } from "vitest";
import { cancelSignal, taskResultSignal } from "../agent/messages.js";
import { toolTaskQueue } from "../agent/dispatch.js";
import type { StreamPublish } from "../agent/types.js";
import {
  spaceThreadWorkflowId,
  threadMessageSignal,
  threadSnapshotQuery,
  type SpaceThreadActivities,
} from "./space-thread-workflow.js";

const workflowsPath = fileURLToPath(
  new URL(existsSync(fileURLToPath(new URL("../workflows/index.ts", import.meta.url))) ? "../workflows/index.ts" : "../workflows/index.js", import.meta.url),
);

async function createThreadEnv(opts?: {
  dispatchImpl?: SpaceThreadActivities["dispatchSpaceAgentRun"];
  dynamicConfig?: readonly string[];
  review?: (input: ThreadReview) => Promise<ThreadDecision>;
}) {
  const env = opts?.review ? await TestWorkflowEnvironment.createTimeSkipping() : await TestWorkflowEnvironment.createLocal({
    server: {
      searchAttributes: [
        "tenant",
        "owner",
        "kind",
        "status",
        "agent",
        "space",
      ].map((name) => defineSearchAttributeKey(name, SearchAttributeType.KEYWORD)),
      ...(opts?.dynamicConfig?.length ? { extraArgs: opts.dynamicConfig.flatMap((v) => ["--dynamic-config-value", v]) } : {}),
    },
  });

  if (opts?.review) await env.connection.operatorService.addSearchAttributes({
    namespace: "default", searchAttributes: { status: 2 },
  }).catch((e: Error) => { if (!e.message.includes("AlreadyExists")) throw e; });
  const published: StreamPublish[] = [];
  const dispatchCalls: Parameters<SpaceThreadActivities["dispatchSpaceAgentRun"]>[0][] = [];
  const summaryCalls: Parameters<NonNullable<SpaceThreadActivities["scheduleThreadSummary"]>>[0][] = [];
  const transcripts = new Map<string, ShownMessage[]>();
  const storeCalls: string[] = [];
  const loadCalls: string[] = [];
  let seq = 0;

  const activities: SpaceThreadActivities = {
    async dispatchSpaceAgentRun(input) {
      dispatchCalls.push(input);
      if (opts?.dispatchImpl) return opts.dispatchImpl(input);
      seq += 1;
      return {
        runId: `run-space-${seq}`,
        agentId: input.agentId,
        agentVersion: 3,
        agentTitle: "Аналитик",
      };
    },
    async publishStream(p) {
      published.push(p);
    },
    async storeTranscript({ runId, messages }) {
      const ref = `blob://thread-transcripts/${runId}/${transcripts.size}`;
      transcripts.set(ref, [...messages]);
      storeCalls.push(ref);
      return ref;
    },
    async loadTranscript({ ref }) {
      loadCalls.push(ref);
      return transcripts.get(ref) ?? [];
    },
    async scheduleThreadSummary(input) {
      summaryCalls.push(input);
    },
  };

  const taskQueue = `space-thread-test-${randomUUID().slice(0, 8)}`;
  const workers = await Promise.all([
    Worker.create({ connection: env.nativeConnection, taskQueue, workflowsPath }),
    Worker.create({ connection: env.nativeConnection, taskQueue: toolTaskQueue("system"), activities }),
    ...(opts?.review ? [Worker.create({ connection: env.nativeConnection, taskQueue: toolTaskQueue("llm"),
      activities: { reviewThreadParticipation: opts.review } })] : []),
  ]);
  const running = Promise.allSettled(workers.map((w) => w.run()));

  return {
    env,
    taskQueue,
    published,
    dispatchCalls,
    summaryCalls,
    storeCalls,
    loadCalls,
    async teardown() {
      for (const w of workers) if (w.getState() === "RUNNING") w.shutdown();
      await running;
      await env.teardown();
    },
  };
}

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("waitUntil timed out");
}

describe("collaborative-spaces: SpaceThreadWorkflow", () => {
  it("acknowledges a job once after publication, without invoking mentioned agents", async () => {
    const test = await createThreadEnv();
    try {
      const handle = await test.env.client.workflow.start("spaceThreadWorkflow", {
        workflowId: spaceThreadWorkflowId("acme", "spc_1", "thr_1"),
        taskQueue: test.taskQueue,
        args: [{tenant: "acme", spaceId: "spc_1", threadId: "thr_1", title: "Jobs", createdBy: "u1"}],
      });
      const taskId = "job-result:" + "a".repeat(32);
      const post = () => handle.executeUpdate("postJobResult", {args: [{taskId, agentId:"analyst", title:"Report", status:"completed", text:"@sales summary"}]});
      expect(await Promise.all([post(),post()])).toEqual([true,true]);
      expect(test.published).toHaveLength(1);
      expect(await post()).toBe(true);
      expect((await handle.query(threadSnapshotQuery)).messages).toMatchObject([{runId:taskId, text:"@sales summary"}]);
      expect(test.dispatchCalls).toHaveLength(0);
      await handle.signal(cancelSignal, {reason:"done"});
      await handle.result();
    } finally {
      await test.teardown();
    }
  }, 30000);
  it("сохраняет переписку коллег без LLM, дедуплицирует по clientMessageId и публикует thread.message", async () => {
    const testEnv = await createThreadEnv();
    try {
      const workflowId = spaceThreadWorkflowId("acme", "spc_1", "thr_1");
      const handle = await testEnv.env.client.workflow.start("spaceThreadWorkflow", {
        workflowId,
        taskQueue: testEnv.taskQueue,
        args: [{ tenant: "acme", spaceId: "spc_1", threadId: "thr_1", title: "Общий тред", createdBy: "u1" }],
      });

      await handle.signal(threadMessageSignal, {
        clientMessageId: "m1",
        userId: "u1",
        userName: "Анна",
        text: "Привет коллеги!",
      });
      await handle.signal(threadMessageSignal, {
        clientMessageId: "m1",
        userId: "u1",
        userName: "Анна",
        text: "Дубликат должен быть проигнорирован",
      });
      await handle.signal(threadMessageSignal, {
        clientMessageId: "m2",
        userId: "u2",
        userName: "Борис",
        text: "Привет!",
      });

      await waitUntil(async () => (await handle.query(threadSnapshotQuery)).messageCount === 2);

      const snap = await handle.query(threadSnapshotQuery);
      expect(snap.messages.map((m) => ({ id: m.id, text: m.text, author: m.author }))).toEqual([
        { id: "m1", text: "Привет коллеги!", author: { kind: "user", id: "u1", name: "Анна" } },
        { id: "m2", text: "Привет!", author: { kind: "user", id: "u2", name: "Борис" } },
      ]);
      expect(snap.activeRuns).toEqual([]);
      expect(testEnv.dispatchCalls).toHaveLength(0);
      expect(testEnv.published.flatMap((p) => p.events).map((e) => e.type)).toEqual([
        "thread.message",
        "thread.message",
      ]);
      expect(testEnv.published.flatMap((p) => p.events).map((e) => ("seq" in e ? e.seq : undefined))).toEqual([1, 2]);
      expect(testEnv.published.map((p) => ({ threadMeta: p.threadMeta }))).toEqual([
        { threadMeta: { tenant: "acme", title: "Общий тред", mentionedUserIds: [], autoReadUserId: "u1" } },
        { threadMeta: { tenant: "acme", title: "Общий тред", mentionedUserIds: [], autoReadUserId: "u2" } },
      ]);

      await handle.signal(cancelSignal, { reason: "done" });
      await handle.result();
    } finally {
      await testEnv.teardown();
    }
  }, 30_000);

  it("запускает @agent со вложениями, отслеживает othersJoinedTurn и завершает ход по taskResultSignal", async () => {
    const testEnv = await createThreadEnv();
    try {
      const workflowId = spaceThreadWorkflowId("acme", "spc_1", "thr_agent");
      const handle = await testEnv.env.client.workflow.start("spaceThreadWorkflow", {
        workflowId,
        taskQueue: testEnv.taskQueue,
        args: [{ tenant: "acme", spaceId: "spc_1", threadId: "thr_agent", title: "Анализ", createdBy: "u1" }],
      });

      await handle.signal(threadMessageSignal, {
        clientMessageId: "m1",
        userId: "u1",
        userName: "Анна",
        text: "@analyst разбери файл",
        attachments: ["art_1"],
        mentions: ["agent:analyst"],
      });

      await waitUntil(async () => (await handle.query(threadSnapshotQuery)).activeRuns.length === 1);
      expect(testEnv.dispatchCalls[0]).toMatchObject({
        tenant: "acme",
        spaceId: "spc_1",
        threadId: "thr_agent",
        threadWorkflowId: workflowId,
        userId: "u1",
        agentId: "analyst",
        attachments: ["art_1"],
      });

      await handle.signal(threadMessageSignal, {
        clientMessageId: "m2",
        userId: "u2",
        userName: "Борис",
        text: "Обрати внимание на итоги за Q4",
      });

      await waitUntil(async () => {
        const snap = await handle.query(threadSnapshotQuery);
        return snap.messageCount === 2 && snap.activeRuns[0]?.othersJoinedTurn === true;
      });

      await handle.signal(taskResultSignal, {
        taskId: "run-space-1",
        agentId: "analyst",
        status: "completed",
        text: "Отчёт готов.",
        artifacts: [],
      });

      await waitUntil(async () => {
        const snap = await handle.query(threadSnapshotQuery);
        return (
          snap.messageCount === 3 &&
          snap.activeRuns.length === 0 &&
          testEnv.published.some((p) => p.events.some((e) => e.type === "assistant.message"))
        );
      });

      const assistantEvent = testEnv.published
        .flatMap((p) => p.events)
        .find((e) => e.type === "assistant.message");
      expect(assistantEvent).toMatchObject({
        type: "assistant.message",
        spaceId: "spc_1",
        threadId: "thr_agent",
        runId: "run-space-1",
        author: { kind: "agent", id: "analyst", name: "Аналитик", agentVersion: 3 },
        text: "Отчёт готов.",
      });

      await handle.signal(cancelSignal, { reason: "done" });
      await handle.result();
    } finally {
      await testEnv.teardown();
    }
  }, 30_000);

  it("выгружает большой транскрипт в S3 при Continue-As-New и восстанавливает его через loadTranscript", async () => {
    const testEnv = await createThreadEnv({ dynamicConfig: ["limit.historyCount.suggestContinueAsNew=10"] });
    try {
      const workflowId = spaceThreadWorkflowId("acme", "spc_1", "thr_large");
      const handle = await testEnv.env.client.workflow.start("spaceThreadWorkflow", {
        workflowId,
        taskQueue: testEnv.taskQueue,
        args: [{ tenant: "acme", spaceId: "spc_1", threadId: "thr_large", title: "Длинный тред", createdBy: "u1" }],
      });

      const bigChunk = "x".repeat(140_000);
      await handle.signal(threadMessageSignal, { clientMessageId: "big-1", userId: "u1", userName: "Анна", text: bigChunk });
      await handle.signal(threadMessageSignal, { clientMessageId: "big-2", userId: "u2", userName: "Борис", text: bigChunk });
      await handle.signal(threadMessageSignal, { clientMessageId: "m-3", userId: "u1", userName: "Анна", text: "ok" });

      // loadCalls records the activity start. The restored workflow still needs to process its result.
      await waitUntil(async () => testEnv.loadCalls.length >= 1 && (await handle.query(threadSnapshotQuery)).ready);
      expect(testEnv.storeCalls.length).toBeGreaterThanOrEqual(1);
      expect(testEnv.loadCalls[0]).toBe(testEnv.storeCalls[0]);

      const snap = await handle.query(threadSnapshotQuery);
      expect(snap.ready).toBe(true);
      expect(snap.messageCount).toBe(3);

      await handle.signal(cancelSignal, { reason: "done" });
      await handle.result();
    } finally {
      await testEnv.teardown();
    }
  }, 30_000);

  it("помещает архивный статус при cancelSignal и отменяет активный дочерний запуск", async () => {
    const childRunId = `run-child-${randomUUID().slice(0, 6)}`;
    const testEnv = await createThreadEnv({
      dispatchImpl: async (input) => ({
        runId: childRunId,
        agentId: input.agentId,
        agentVersion: 1,
        agentTitle: "Секретарь",
      }),
    });
    try {
      const childHandle = await testEnv.env.client.workflow.start("spaceThreadWorkflow", {
        workflowId: childRunId,
        taskQueue: testEnv.taskQueue,
        args: [{ tenant: "acme", spaceId: "spc_1", threadId: "child-stub", title: "child", createdBy: "u1" }],
      });

      const workflowId = spaceThreadWorkflowId("acme", "spc_1", "thr_archive");
      const handle = await testEnv.env.client.workflow.start("spaceThreadWorkflow", {
        workflowId,
        taskQueue: testEnv.taskQueue,
        args: [{ tenant: "acme", spaceId: "spc_1", threadId: "thr_archive", title: "Архив", createdBy: "u1" }],
      });

      await handle.signal(threadMessageSignal, {
        clientMessageId: "m1",
        userId: "u1",
        userName: "Анна",
        text: "@secretary проверь документы",
        mentions: ["agent:secretary"],
      });
      await waitUntil(async () => (await handle.query(threadSnapshotQuery)).activeRuns.length === 1);

      await handle.signal(cancelSignal, { reason: "space_archived" });
      const res = await handle.result();
      expect(res).toEqual({ archived: true, messageCount: 1 });
      expect(testEnv.published.some((p) => p.archiveThread?.tenant === "acme" && p.archiveThread?.spaceId === "spc_1" && p.archiveThread?.threadId === "thr_archive")).toBe(true);

      const childRes = await childHandle.result();
      expect(childRes).toEqual({ archived: true, messageCount: 0 });
    } finally {
      await testEnv.teardown();
    }
  }, 30_000);

  it("подставляет реальные имена пользователей и Оркестратора в контекст треда и передаёт чистый taskTitle", async () => {
    const testEnv = await createThreadEnv();
    try {
      const workflowId = spaceThreadWorkflowId("acme", "spc_1", "thr_names");
      const handle = await testEnv.env.client.workflow.start("spaceThreadWorkflow", {
        workflowId,
        taskQueue: testEnv.taskQueue,
        args: [{ tenant: "acme", spaceId: "spc_1", threadId: "thr_names", title: "Имена", createdBy: "user:2" }],
      });

      await handle.signal(threadMessageSignal, {
        clientMessageId: "m1",
        userId: "user:2",
        userName: "user:2",
        text: "привет",
        interactiveAt: 123,
        mentions: ["agent:harness"],
      });
      await waitUntil(async () => (await handle.query(threadSnapshotQuery)).activeRuns.length === 1);
      expect((await handle.query(threadSnapshotQuery)).messages[0]).toMatchObject({ addressedAgentIds: ["harness"], text: "привет" });
      expect(testEnv.published.flatMap(p => p.events)).toContainEqual(expect.objectContaining({
        type: "thread.message", messageId: "m1", addressedAgentIds: ["harness"],
      }));
      await handle.signal(taskResultSignal, {
        taskId: testEnv.dispatchCalls[0] ? (await handle.query(threadSnapshotQuery)).activeRuns[0]!.runId : "r1",
        agentId: "harness",
        status: "completed",
        text: "Привет! Чем помочь?",
        artifacts: [],
      });
      await waitUntil(async () => (await handle.query(threadSnapshotQuery)).messageCount === 2);

      await handle.signal(threadMessageSignal, {
        clientMessageId: "m2",
        userId: "user:2",
        userName: "Иван Сотрудник",
        text: "@sales-report покажи выручку",
        mentions: ["agent:sales-report"],
      });
      await waitUntil(async () => testEnv.dispatchCalls.length === 2);

      expect(testEnv.dispatchCalls[0]?.preferenceTurn).toEqual({ at: 123, id: "m1", text: "привет" });
      expect(testEnv.dispatchCalls[1]?.preferenceTurn).toBeUndefined();
      const secondDispatch = testEnv.dispatchCalls[1] as { prompt: string; taskTitle?: string };
      expect(secondDispatch.taskTitle).toBe("@sales-report покажи выручку");
      expect(secondDispatch.prompt).toContain("[Иван Сотрудник]: привет");
      expect(secondDispatch.prompt).toContain("[Атлас]: Привет! Чем помочь?");
      expect(secondDispatch.prompt).toContain("Текущий запрос (Иван Сотрудник):");
      expect(secondDispatch.prompt).not.toContain("[user:2]:");
      expect(secondDispatch.prompt).not.toContain("[harness]:");

      const snap = await handle.query(threadSnapshotQuery);
      expect(snap.messages[0]?.author?.name).toBe("Иван Сотрудник");

      await handle.signal(cancelSignal, { reason: "done" });
      await handle.result();
    } finally {
      await testEnv.teardown();
    }
  }, 30_000);

  it("quota-enforcement: публикует долговечное событие quota.exceeded при отказе dispatchSpaceAgentRun по квоте", async () => {
    const quota: QuotaExceededDetail = {
      scope: "department",
      window: "weekly",
      limit: 50_000,
      used: 50_000,
      remaining: 0,
      resetsAt: "2026-12-14T00:00:00.000Z",
      departmentName: "Отдел продаж",
    };
    const testEnv = await createThreadEnv({
      dispatchImpl: async () => {
        throw ApplicationFailure.create({
          type: "QuotaExceededError",
          message: "department budget exceeded",
          nonRetryable: true,
          details: [quota],
        });
      },
    });
    try {
      const workflowId = spaceThreadWorkflowId("acme", "spc_1", "thr_quota");
      const handle = await testEnv.env.client.workflow.start("spaceThreadWorkflow", {
        workflowId,
        taskQueue: testEnv.taskQueue,
        args: [{ tenant: "acme", spaceId: "spc_1", threadId: "thr_quota", title: "Квота", createdBy: "user:2" }],
      });

      await handle.signal(threadMessageSignal, {
        clientMessageId: "mq1",
        userId: "user:2",
        userName: "Анна",
        text: "@sales-report покажи отчёт",
        mentions: ["agent:sales-report"],
      });

      await waitUntil(async () => testEnv.published.flatMap((p) => p.events).some((e) => e.type === "quota.exceeded"));
      const events = testEnv.published.flatMap((p) => p.events);
      const qe = events.find((e) => e.type === "quota.exceeded");
      expect(qe).toMatchObject({
        type: "quota.exceeded",
        spaceId: "spc_1",
        threadId: "thr_quota",
        quota,
      });
      // Must NOT emit a plain-text assistant error message for quota_exceeded
      expect(events.filter((e) => e.type === "assistant.message")).toHaveLength(0);

      await handle.signal(cancelSignal, { reason: "done" });
      await handle.result();
    } finally {
      await testEnv.teardown();
    }
  }, 30_000);

  it("triggers background scheduleThreadSummary at 12 messages and on archive without blocking thread chat", async () => {
    const testEnv = await createThreadEnv();
    try {
      const workflowId = spaceThreadWorkflowId("acme", "spc_1", "thr_summary");
      const handle = await testEnv.env.client.workflow.start("spaceThreadWorkflow", {
        workflowId,
        taskQueue: testEnv.taskQueue,
        args: [{ tenant: "acme", spaceId: "spc_1", threadId: "thr_summary", title: "#pricing", createdBy: "user:1" }],
      });

      for (let i = 1; i <= 12; i += 1) {
        await handle.signal(threadMessageSignal, {
          clientMessageId: `ms-${i}`,
          userId: "user:1",
          userName: "Елена",
          text: `Сообщение ${i}: обсуждаем условия скидки 7%`,
        });
      }

      await waitUntil(async () => testEnv.summaryCalls.length >= 1);
      expect(testEnv.summaryCalls[0]).toMatchObject({
        tenant: "acme",
        spaceId: "spc_1",
        threadId: "thr_summary",
        threadTitle: "#pricing",
        fromSeq: 1,
        toSeq: 12,
      });
      expect(testEnv.summaryCalls[0]?.messages).toHaveLength(12);

      // Send 3 more messages and archive -> triggers a second summary for seq 13..15
      for (let i = 13; i <= 15; i += 1) {
        await handle.signal(threadMessageSignal, {
          clientMessageId: `ms-${i}`,
          userId: "user:2",
          userName: "CFO",
          text: `Финальное согласование #${i}`,
        });
      }
      await waitUntil(async () => (await handle.query(threadSnapshotQuery)).messageCount === 15);
      await handle.signal(cancelSignal, { reason: "archived" });
      await handle.result();

      expect(testEnv.summaryCalls).toHaveLength(2);
      expect(testEnv.summaryCalls[1]).toMatchObject({
        fromSeq: 13,
        toSeq: 15,
      });
    } finally {
      await testEnv.teardown();
    }
  }, 30_000);
});

it("starts all unique mentions concurrently, shares context and isolates denials", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const t = await createThreadEnv({ dispatchImpl: async ({ agentId }) => {
    if (agentId === "first") await blocked;
    if (agentId.startsWith("denied")) throw ApplicationFailure.nonRetryable("refused", "RunRefused");
    return { runId: "run-" + agentId, agentId, agentVersion: 1, agentTitle: agentId };
  } });
  try {
    const handle = await t.env.client.workflow.start("spaceThreadWorkflow", {
      workflowId: "thread/acme/s/t", taskQueue: t.taskQueue,
      args: [{ tenant: "acme", spaceId: "s", threadId: "t", title: "Test", createdBy: "u" }],
    });
    const msg = { userId: "u", userName: "U", clientMessageId: "m", text: "Compare", attachments: ["docs/a.csv"],
      mentions: ["agent:first", "user:user:2", "agent:denied1", "agent:second", "agent:denied2", "agent:first"] };
    await handle.signal(threadMessageSignal, msg);
    await handle.signal(threadMessageSignal, msg);
    await waitUntil(async () => t.dispatchCalls.length === 4);
    release();
    await waitUntil(async () => (await handle.query(threadSnapshotQuery)).messageCount === 3);
    const snap = await handle.query(threadSnapshotQuery);
    expect(snap.messages[0]?.addressedAgentIds).toEqual(["first", "denied1", "second", "denied2"]);
    expect(snap.activeRuns.map(a => a.agentId).sort()).toEqual(["first", "second"]);
    expect(new Set(snap.messages.map(m => m.id)).size).toBe(3);
    expect(t.dispatchCalls.every(d => d.prompt === t.dispatchCalls[0]!.prompt && d.attachments?.[0] === "docs/a.csv")).toBe(true);
    expect(t.dispatchCalls).toHaveLength(4);
  } finally {
    release();
    await t.teardown();
  }
}, 30000);

describe("orchestrator participation", () => {
  it("mediates a human discussion once, waits for tasks, nudges once and respects /quiet", async () => {
    const calls: ThreadReview[] = [];
    const t = await createThreadEnv({ review: async input => {
      calls.push(input);
      return calls.length === 1 ? { action: "mediate", version: 7, text: "Разделим запуск и доставку?" }
        : input.stage === "idle" ? { action: "remind", version: 7, text: "Кто согласует макет?" }
        : { action: "wait" };
    } });
    try {
      const thread = await t.env.client.workflow.start("spaceThreadWorkflow", {
        workflowId: "thread/acme/s/t", taskQueue: t.taskQueue,
        args: [{ tenant: "acme", spaceId: "s", threadId: "t", title: "План", createdBy: "u" }],
      });
      let n = 0;
      const send = (text: string, mentions?: string[]) => thread.signal(threadMessageSignal, {
        text, clientMessageId: String(++n), userId: "user:" + (n % 2), userName: "Person", mentions,
      });
      const snap = () => thread.query(threadSnapshotQuery);
      await send("Запуск в пятницу");
      await send("Склад открывается в среду");
      await waitUntil(async () => (await snap()).messageCount === 2);
      await t.env.sleep("1 minute");
      expect(calls).toHaveLength(0);
      await t.env.sleep("1 minute");
      await waitUntil(async () => (await snap()).messageCount === 3);
      expect((await snap()).messages[1]?.addressedAgentIds).toBeUndefined();
      expect((await snap()).messages[2]).toMatchObject({ seq: 3, author: { id: "harness", agentVersion: 7 } });
      expect(t.dispatchCalls).toHaveLength(0);
      expect(calls[0]!.messages.map(m => m.speaker)).toEqual(["P1", "P2"]);
      await t.env.sleep("1 day");
      expect(calls).toHaveLength(1);
      await send("Где макет?", ["agent:designer"]);
      await waitUntil(async () => (await snap()).activeRuns.length === 1);
      await t.env.sleep("5 hours");
      expect(calls).toHaveLength(1);
      await thread.signal(taskResultSignal, { taskId: "run-space-1", agentId: "designer", status: "completed",
        title: "Макет", text: "Нужна проверка юриста", artifacts: [] });
      await waitUntil(async () => (await snap()).messageCount === 5);
      await t.env.sleep("3 minutes");
      await waitUntil(async () => calls.length === 2);
      expect(calls[1]!.messages.at(-1)?.kind).toBe("agent");
      await t.env.sleep("5 hours");
      await waitUntil(async () => (await snap()).messageCount === 6);
      expect((await snap()).messages.at(-1)?.text).toBe("Кто согласует макет?");
      await t.env.sleep("2 days");
      expect(calls).toHaveLength(3);
      await send("/quiet");
      await send("Закрыто?");
      await send("Уже всё.");
      await waitUntil(async () => (await snap()).messageCount === 9);
      await t.env.sleep("6 hours");
      expect(calls).toHaveLength(3);
      await send("/participate");
      await send("Новая тема?");
      await waitUntil(async () => (await snap()).messageCount === 11);
      await t.env.sleep("5 hours");
      await waitUntil(async () => calls.length === 4);
      expect(calls[3]!.messages).toHaveLength(1);
      await thread.signal(cancelSignal, { reason: "done" });
      await thread.result();
    } finally { await t.teardown(); }
  }, 45000);

  it("keeps publishing while the reviewer is thinking and discards a stale suggestion", async () => {
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    let started = false;
    const t = await createThreadEnv({ review: async () => {
      started = true;
      await hold;
      return { action: "mediate", text: "Stale", version: 1 };
    } });
    try {
      const thread = await t.env.client.workflow.start("spaceThreadWorkflow", {
        workflowId: "thread/acme/s/t", taskQueue: t.taskQueue,
        args: [{ tenant: "acme", spaceId: "s", threadId: "t", title: "План", createdBy: "u" }],
      });
      const send = (text: string) => thread.signal(threadMessageSignal, {
        text, clientMessageId: text, userId: "u", userName: "Alex",
      });
      await send("Пятница?");
      await send("Среда?");
      await waitUntil(async () => (await thread.query(threadSnapshotQuery)).messageCount === 2);
      await t.env.sleep("91 seconds");
      await waitUntil(async () => started);
      await send("Решили!");
      await waitUntil(async () => (await thread.query(threadSnapshotQuery)).messageCount === 3);
      release();
      await t.env.sleep("10 seconds");
      await thread.signal(cancelSignal, { reason: "done" });
      await thread.result();
      expect(t.published.flatMap(p => p.events).map(e => e.type)).toEqual(Array(3).fill("thread.message"));
    } finally { release(); await t.teardown(); }
  }, 45000);
});

it("workspace thread changes check titles, deduplicate posts, and archive",async()=>{
 const t=await createThreadEnv();
 try{
  const h=await t.env.client.workflow.start("spaceThreadWorkflow",{
    workflowId:spaceThreadWorkflowId("acme","spc_wa","thr_wa"),taskQueue:t.taskQueue,
    args:[{tenant:"acme",spaceId:"spc_wa",threadId:"thr_wa",title:"A",createdBy:"user:1"}]
  });
  const edit=(data:object)=>h.executeUpdate("workspaceThreadAction",{args:[data]});
  expect(await edit({expectedTitle:"A",op:"rename",title:"B"})).toBe(true);
  expect(await edit({expectedTitle:"A",op:"archive"})).toBe(false);
  const post={expectedTitle:"B",op:"post",message:{clientMessageId:"test",userId:"user:1",userName:"Test",text:"hello"}};
  expect(await edit(post)).toBe(true);
  expect(await edit(post)).toBe(true);
  expect(await h.query(threadSnapshotQuery)).toMatchObject({title:"B",messageCount:1});
  expect(await edit({expectedTitle:"B",op:"archive"})).toBe(true);
  expect(await h.result()).toMatchObject({archived:true});
 }finally{await t.teardown()}
},60000);

it("thread replies notify the author, edits require authorship and preserve quoted text", async () => {
  const t = await createThreadEnv();
  try {
    const target = { spaceId: "spc_r", threadId: "thr_r" };
    const h = await t.env.client.workflow.start("spaceThreadWorkflow", {
      workflowId: spaceThreadWorkflowId("acme", target.spaceId, target.threadId),
      taskQueue: t.taskQueue,
      args: [{ tenant: "acme", ...target, title: "Chat", createdBy: "user:1" }],
    });
    const req = (userId: string, op: string) =>
      h.executeUpdate("messageAction", {
        args: [{ userId, userName: "B", target, action: { op, messageId: "src", revision: 1, text: "corrected" } }],
      });
    await h.executeUpdate("workspaceThreadAction", {
      args: [{ expectedTitle: "Chat", op: "post", message: { clientMessageId: "src", userId: "user:1", userName: "A", text: "hello" } }],
    });
    expect(await req("user:2", "edit")).toEqual({ error: "forbidden" });
    expect(await req("user:2", "reply")).toEqual({});
    expect(await req("user:1", "edit")).toEqual({});
    expect(await req("user:1", "edit")).toEqual({ error: "conflict" });
    const snap = await h.query(threadSnapshotQuery);
    expect(snap.messages[0]).toMatchObject({ revision: 2, text: "corrected" });
    expect(snap.messages[0]).not.toHaveProperty("versions");
    expect(snap.messages[1]?.replyTo).toMatchObject({ revision: 1, text: "hello", author: "A" });
    expect(t.published.some((x) => x.threadMeta?.mentionedUserIds?.includes("user:1"))).toBe(true);
    await h.terminate();
  } finally {
    await t.teardown();
  }
}, 60000);

it("reviews replies to Atlas promptly, respects silence and leaves explicit @ calls to the agent", async () => {
  const calls: ThreadReview[] = [];
  const t = await createThreadEnv({ review: async input => {
    calls.push(input);
    const last = input.messages.at(-1)!;
    if (last.text === "ладно извини братан") return { action: "react", emoji: "🤝", anchor: last.seq };
    if (last.text === "А документ остался?") return { action: "reply", text: "Да, он на месте.", version: 6 };
    return { action: "silent" };
  } });
  try {
    const target = { spaceId: "s", threadId: "t" };
    const user = { userId: "user:1", userName: "Дмитрий" };
    const thread = await t.env.client.workflow.start("spaceThreadWorkflow", {
      workflowId: "thread/acme/s/t", taskQueue: t.taskQueue,
      args: [{ tenant: "acme", ...target, title: "План", createdBy: user.userId }],
    });
    const snap = () => thread.query(threadSnapshotQuery);
    const post = (text: string, mentions?: string[]) =>
      thread.signal(threadMessageSignal, { ...user, clientMessageId: text, text, mentions });
    const reply = async (messageId: string, text: string, mentions?: string[]) => {
      expect(await thread.executeUpdate("messageAction", {
        args: [{ ...user, target, action: { op: "reply", messageId, revision: 1, text, mentions } }],
      })).toEqual({});
      await waitUntil(async () => (await snap()).messages.at(-1)?.text === text);
      await t.env.sleep("4 seconds");
    };
    await post("Хватит напоминать", ["agent:harness"]);
    await waitUntil(async () => (await snap()).activeRuns.length === 1);
    const source = "run-space-1";
    const quote = "Понял, снимаю. Документ на месте.";
    await thread.signal(taskResultSignal, { taskId: source, agentId: "harness", status: "completed",
      title: "Итог", text: quote, artifacts: [] });
    await waitUntil(async () => (await snap()).messageCount === 2);
    await post("🥳");
    await reply(source, "ладно извини братан");
    await waitUntil(async () => !!(await snap()).messages[3]?.reactions);
    expect(calls[0]?.mode).toBe("direct");
    expect(calls[0]?.messages.at(-1)).toEqual({ seq: 4, kind: "human", speaker: "P1", quotedAtlas: quote, text: "ладно извини братан" });
    expect((await snap()).messages[3]?.reactions?.items).toEqual([{ actor: "agent:harness", name: "Атлас", emoji: "🤝" }]);
    expect((await snap()).messages[2]?.reactions).toBeUndefined();
    await reply(source, "А документ остался?");
    await waitUntil(async () => (await snap()).messages.at(-1)?.text === "Да, он на месте.");
    await reply((await snap()).messages.at(-1)!.id, "Можно не отвечать");
    await waitUntil(async () => calls.length === 3);
    await t.env.sleep("5 hours");
    expect((await snap()).messageCount).toBe(7);
    expect(calls).toHaveLength(3);
    await reply("🥳", "Ответ человеку");
    await post("/quiet");
    await reply(source, "Тихо");
    await post("/participate");
    await reply(source, "Проверь документ", ["agent:harness"]);
    await waitUntil(async () => t.dispatchCalls.length === 2);
    await thread.signal(taskResultSignal, { taskId: "run-space-2", agentId: "harness", status: "completed",
      title: "Итог", text: "Проверил.", artifacts: [] });
    await waitUntil(async () => (await snap()).messages.at(-1)?.text === "Проверил.");
    await t.env.sleep("5 hours");
    expect(calls).toHaveLength(3);
    await thread.terminate();
  } finally {
    await t.teardown();
  }
}, 60000);
