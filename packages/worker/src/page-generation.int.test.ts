import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import {
  pageBuilderSpecBlobs,
  S3BlobStore,
  ScriptedLanguageModel,
  type ScriptedReply,
} from "@megabrain/activities";
import { TokenVerifier } from "@megabrain/auth";
import type { ServerMessage, StreamEvent } from "@megabrain/contracts";
import { startStub, type RunningStub } from "@megabrain/cortex-stub";
import {
  CortexSpaceAccess,
  openClient,
  startGateway,
  TemporalRuntime,
  type Gateway,
  type TestClient,
} from "@megabrain/gateway";
import { buildSpaceServer, migrate, ObjectStore, SpaceDb } from "@megabrain/space";
import { DeviceRevocations, SpacePresenceRegistry, StreamHub } from "@megabrain/stream";
import { spaceThreadWorkflowId } from "@megabrain/workflows";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRuntime, type Runtime } from "./runtime.js";

/**
 * Stand integration test for `generic-page-agent` (Task 5.1):
 * Runs against `pnpm stand:up` (Temporal, Postgres, MinIO/S3, Redis), `cortex-stub`,
 * real `@megabrain/space`, Redis Stream, `ScriptedLanguageModel`, and real headless Electron 45.7.0.
 */
const s3 = {
  endpoint: "http://127.0.0.1:18333",
  bucket: "megabrain",
  accessKeyId: "megabrain",
  secretAccessKey: "megabrain-dev-secret",
  prefix: `test/page-${process.pid}-${Date.now()}/`,
};

const names = (o: LanguageModelV4CallOptions) => (o.tools ?? []).map((t) => ("name" in t ? t.name : ""));
const callId = () => `c-${randomUUID().slice(0, 8)}`;

const BROKEN_DASHBOARD = `
import { Dashboard, Footer } from "./kit";
export default function App() {
  return (
    <Dashboard title="Продажи Q2">
      <div className="w-[620px] rounded-xl bg-slate-100 p-4 text-slate-800">Широкий блок с переполнением</div>
      <Footer updatedAt="2026-05-15" />
    </Dashboard>
  );
}
`;

const FIXED_DASHBOARD = `
import { useState } from "react";
import { Chart, Dashboard, DataTable, FilterBar, Footer, KpiCard, StatusPill } from "./kit";

const ROWS = [
  { region: "EU", revenue: 420, status: "ok" },
  { region: "APAC", revenue: 315, status: "ok" },
];

export default function App() {
  const [search, setSearch] = useState("");
  const visible = ROWS.filter((r) => r.region.toLowerCase().includes(search.toLowerCase()));
  return (
    <Dashboard title="Продажи Q2" subtitle="Исправленная версия после итерации 1">
      <div className="pk-grid-2">
        <KpiCard label="Выручка" value="735 млн ₽" delta="+18%" trend="up" />
        <KpiCard label="Регионы" value={visible.length} status={{ kind: "on_track", label: "Активно" }} />
      </div>
      <FilterBar search={search} onSearchChange={setSearch} activeCount={search ? 1 : 0} onReset={() => setSearch("")} />
      <Chart
        title="Выручка по регионам"
        height={240}
        option={{
          xAxis: { type: "category", data: visible.map((r) => r.region), name: "Регион" },
          yAxis: { type: "value", name: "млн ₽" },
          series: [{ type: "bar", data: visible.map((r) => r.revenue), itemStyle: { color: "#1d4ed8" } }],
        }}
      />
      <DataTable
        rows={visible}
        totalRows={120}
        columns={[
          { key: "region", label: "Регион" },
          { key: "revenue", label: "Выручка", align: "right" },
          { key: "status", label: "Статус", render: () => <StatusPill status="ok" label="Норма" /> },
        ]}
      />
      <Footer updatedAt="2026-05-15" sources={["inbox/sales.csv"]} />
    </Dashboard>
  );
}
`;

const REVISED_DASHBOARD = FIXED_DASHBOARD.replace("Продажи Q2", "Продажи Q2 (обновлено)");

describe("page-generation: Сквозной 6-фазный цикл на стенде (harness, revise, общий Space, отмена)", () => {
  const tag = randomUUID().slice(0, 8);
  const spaceId = `spc-page-${tag}`;
  const harnessKey = "harness/acme/user:42";
  const createdThreadIds: string[] = [];

  let stub: RunningStub;
  let db: SpaceDb;
  let spaceUrl: string;
  let closeSpace: () => Promise<void>;
  let rt: Runtime;
  let gw: Gateway;
  let desk: TestClient;

  let builderIteration = 0;
  let lastBuildHash = "";
  let savedHtmlPath = "";
  let holdNextBuilderTurn = false;
  let heldTurnEntered: (() => void) | null = null;

  const eventsFor = async (streamKey: string): Promise<StreamEvent[]> =>
    (await rt.stream.readAfter(streamKey, undefined)).records.map((r) => r.event);

  const until = async (fn: () => Promise<boolean> | boolean, ms = 90_000) => {
    const deadline = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > deadline) throw new Error("timeout waiting for condition");
      await delay(150);
    }
  };

  // Vision model script for page.review@1.
  const vlmModel = new ScriptedLanguageModel((): ScriptedReply => ({
    text: [
      JSON.stringify({
        scores: { hierarchy: 5, alignment: 5, spacing: 4, typography: 5, color: 4, dataViz: 5, consistency: 5, density: 4 },
        kindChecksPassed: true,
        evidence: ["Видны результаты фильтрации"], decision: "accept", briefSatisfied: true,
        issues: [],
        summary: "Визуальная структура и контраст соответствуют стандарту Page Kit.",
      }),
    ],
  }));

  // Agent model script driving harness, Space agent, and 6-phase page-builder (including iteration 1 fix -> iteration 2 pass).
  const agentModel = new ScriptedLanguageModel((o): ScriptedReply => {
    const toolNames = names(o);
    const isPageBuilder = toolNames.includes("page_build_1");
    const last = o.prompt[o.prompt.length - 1];
    const promptJson = JSON.stringify(o.prompt);

    if (!isPageBuilder) {
      if (last?.role === "user") {
        if (promptJson.includes("доработай")) {
          return {
            toolCalls: [
              {
                id: callId(),
                name: "page_create_1",
                input: {
                  brief: "Обнови заголовок дашборда продаж",
                  kind: "dashboard",
                  title: "Продажи Q2 (обновлено)",
                  revise: { artifactRef: savedHtmlPath, instructions: "Обнови заголовок" },
                },
              },
            ],
          };
        }
        if (promptJson.includes("отмени меня")) {
          return {
            toolCalls: [
              {
                id: callId(),
                name: "page_create_1",
                input: {
                  brief: "Долгий отчёт для проверки отмены",
                  kind: "report",
                  title: "Отменяемый отчёт",
                  data: [{ path: "inbox/sales.csv" }],
                },
              },
            ],
          };
        }
        return {
          toolCalls: [
            {
              id: callId(),
              name: "page_create_1",
              input: {
                brief: "Собери интерактивный дашборд продаж Q2",
                kind: "dashboard",
                title: "Продажи Q2",
                data: [{ path: "inbox/sales.csv" }],
              },
            },
          ],
        };
      }
      return { text: ["Готово: интерактивный дашборд продаж создан и проверен."] };
    }

    // Cancellation scenario pauses stream chunks inside page-builder until cancelled via run.cancel.
    if (holdNextBuilderTurn) {
      holdNextBuilderTurn = false;
      heldTurnEntered?.();
      return { text: ["Готовлю структуру...", "Проверяю вёрстку...", "Завершаю..."], delayMs: 2500 };
    }

    // page-builder 6-phase state machine driven by previous tool outputs.
    const isRevise = promptJson.includes("Режим доработки (revise)");
    const isSharedSpace = promptJson.includes("Командный дашборд") || promptJson.includes("supplier-monitor");
    if (last?.role === "user") {
      builderIteration = 0;
      const sourcePath = isRevise ? savedHtmlPath : "inbox/sales.csv";
      return {
        toolCalls: [
          { id: callId(), name: "skill_load", input: { name: "page-analytics" } },
          { id: callId(), name: "page_load_data_1", input: { sources: [{ path: sourcePath }] } },
        ],
      };
    }

    const lastText = JSON.stringify(last);
    if (lastText.includes('"planPath"')) {
      builderIteration = 1;
      const firstCode = isRevise ? REVISED_DASHBOARD : isSharedSpace ? FIXED_DASHBOARD : BROKEN_DASHBOARD;
      return {
        toolCalls: [{ id: callId(), name: "page_write_files_1", input: { files: { "src/App.tsx": firstCode } } }],
      };
    }
    if (lastText.includes('"loaded"')) {
      return {
        toolCalls: [
          {
            id: callId(),
            name: "page_write_files_1",
            input: {
              plan: {
                kind: "dashboard",
                title: isRevise ? "Продажи Q2 (обновлено)" : "Продажи Q2",
                tldr: "Интерактивный дашборд продаж с ECharts SVG",
                skillsUsed: ["page-analytics"],
                sections: [{ id: "kpi", title: "KPI и график", components: ["KpiCard", "Chart", "DataTable"] }],
              },
            },
          },
        ],
      };
    }
    if (lastText.includes('"written":["src/App.tsx"]')) {
      return { toolCalls: [{ id: callId(), name: "page_build_1", input: {} }] };
    }
    if (lastText.includes('"durationMs"') && lastText.includes('"hash"') && !lastText.includes('"scenarios"')) {
      const m = /"hash":"([0-9a-f]+)"/.exec(lastText);
      if (m?.[1]) lastBuildHash = m[1];
      return { toolCalls: [{ id: callId(), name: "page_check_1", input: { kind: "dashboard" } }] };
    }
    if (lastText.includes('"interactiveControls"')) {
      if (lastText.includes('"pass":false')) {
        // Iteration 1 caught real overflow defect -> fix in iteration 2!
        builderIteration = 2;
        return {
          toolCalls: [{ id: callId(), name: "page_write_files_1", input: { files: { "src/App.tsx": FIXED_DASHBOARD } } }],
        };
      }
      return {
        toolCalls: [
          {
            id: callId(),
            name: "page_behave_1",
            input: {
              kind: "dashboard",
              scenarios: [
                {
                  name: "filter-region",
                  steps: [
                    { action: "type", selector: 'input[type="search"]', text: "EU", checkpoint: true },
                    { action: "assert", selector: "[data-truncation-notice]", expect: { textContains: "Показано 1 из 120" } },
                  ],
                },
              ],
            },
          },
        ],
      };
    }
    if (lastText.includes('"scenarios"') && lastText.includes('"pass":true')) {
      const shotMatch = /"blobRef":"(blob:\/\/[^"]+)"/.exec(promptJson);
      const blobRef = shotMatch?.[1] ?? "blob://missing";
      return {
        toolCalls: [
          {
            id: callId(),
            name: "page_review_1",
            input: { buildHash: lastBuildHash, kind: "dashboard", screenshots: [{ viewport: "desktop", blobRef }] },
          },
        ],
      };
    }
    if (lastText.includes('"minScore"')) {
      return {
        toolCalls: [
          {
            id: callId(),
            name: "page_snapshot_1",
            input: {
              slug: isRevise ? "sales-q2-v2" : "sales-q2",
              title: isRevise ? "Продажи Q2 (обновлено)" : "Продажи Q2",
              kind: "dashboard",
              skillsUsed: ["page-analytics"],
              sources: ["inbox/sales.csv"],
            },
          },
        ],
      };
    }
    return { text: [`Страница создана за ${builderIteration} итер.`] };
  });

  beforeAll(async () => {
    await migrate("postgres://temporal:temporal@127.0.0.1:15432/megabrain");
    stub = await startStub((c) => {
      c.spaces[spaceId] = {
        title: "Sales Space",
        status: "active",
        quotaBytes: 500 * 1024 * 1024,
        agents: ["supplier-monitor"],
        connections: [],
        members: { "user:42": "owner", "user:7": "editor" },
      };
    });
    db = new SpaceDb("postgres://megabrain_space:megabrain_space@127.0.0.1:15432/megabrain");
    const objects = new ObjectStore({
      bucket: s3.bucket,
      config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } },
    });
    const space = buildSpaceServer({ db, objects, verifier: new TokenVerifier({ cortexUrl: stub.baseUrl }), technicalTokens: [stub.technicalToken] });
    await space.listen({ port: 0, host: "127.0.0.1" });
    spaceUrl = `http://127.0.0.1:${(space.server.address() as AddressInfo).port}`;
    closeSpace = () => space.close();

    // Provision shared Space bucket row for shared Space delegation test.
    const createSpaceRes = await fetch(`${spaceUrl}/v1/spaces`, {
      method: "POST",
      headers: { authorization: `Bearer ${stub.technicalToken}`, "content-type": "application/json" },
      body: JSON.stringify({ tenant: "acme", spaceId: `shared:${spaceId}`, kind: "shared", quotaBytes: 500 * 1024 * 1024 }),
    });
    if (!createSpaceRes.ok) throw new Error(`failed to create shared space: ${createSpaceRes.status}`);

    const blobs = new S3BlobStore({
      bucket: s3.bucket,
      prefix: s3.prefix,
      config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } },
    });
    for (const [a, v] of [["harness", 1], ["supplier-monitor", 8]] as const) {
      await blobs.putText(`blob://specs/${a}/${v}/instructions.md`, "test");
    }
    for (const [ref, text] of Object.entries(pageBuilderSpecBlobs(1))) {
      await blobs.putText(ref, text);
    }

    rt = await createRuntime(
      {
        temporalAddress: "127.0.0.1:7233",
        namespace: process.env.MB_TEST_NAMESPACE ?? "acme",
        buildId: "test-page",
        redisUrl: "redis://127.0.0.1:16379",
        cortexUrl: stub.baseUrl,
        cortexToken: stub.technicalToken,
        technicalToken: stub.technicalToken,
        spaceUrl,
        s3,
        vault: { address: "http://127.0.0.1:18200", token: "dev-root" },
        mcpConnections: [],
        harnessTaskQueue: `harness-page-${tag}`,
        farmTaskQueue: `farm-page-${tag}`,
        sandbox: { mode: "process", maxConcurrent: 2 },
        unversioned: true,
      },
      {
        modelResolver: () => agentModel,
        visionModelsResolver: async () => [{ model: vlmModel, ref: { provider: "armada", id: "qwen3.8-vl" } }],
      },
    );

    await rt.client.workflow.getHandle(harnessKey).terminate("setup").catch(() => undefined);
    await rt.redis.del(rt.stream.key(harnessKey));
    void rt.run();

    const spaceAccess = new CortexSpaceAccess(rt.cortex, rt.redis, 60, `page-sa-${tag}:`);
    const spacePresence = new SpacePresenceRegistry(rt.redis, 60, `page-sp-${tag}:`);
    gw = await startGateway({
      runtime: new TemporalRuntime(rt.client, { spaceTaskQueue: `harness-page-${tag}` }),
      hub: new StreamHub(rt.stream, 200),
      presence: rt.presence,
      spacePresence,
      spaceAccess,
      bridge: rt.bridge,
      revocations: new DeviceRevocations(rt.redis),
      verifier: new TokenVerifier({ cortexUrl: stub.baseUrl }),
      gatewayId: "gw-page",
      async subscribeDeviceCalls() {
        return () => undefined;
      },
    });

    await rt.client.workflow.execute("provisionUserWorkflow", {
      taskQueue: `harness-page-${tag}`,
      workflowId: `provision/acme/user:42/${tag}`,
      args: [{ tenant: "acme", userId: "user:42" }],
    });

    // Seed inbox/sales.csv into user:42 personal space and shared space.
    const harnessToken = (await rt.permissions.get(harnessKey)).token;
    await fetch(`${spaceUrl}/v1/files/write`, {
      method: "POST",
      headers: { authorization: `Bearer ${harnessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ path: "inbox/sales.csv", content: "region,revenue\nEU,420\nAPAC,315\n", mediaType: "text/csv" }),
    });
    const sharedMember = await spaceAccess.getMember("acme", spaceId, "user:42");
    if (sharedMember) {
      await fetch(`${spaceUrl}/v1/files/write`, {
        method: "POST",
        headers: { authorization: `Bearer ${sharedMember.spaceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ path: "inbox/sales.csv", content: "region,revenue\nEU,420\nAPAC,315\n", mediaType: "text/csv" }),
      });
    }

    const sess = (await (
      await fetch(`${stub.baseUrl}/stub/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId: "user:42", deviceId: "dev-1" }),
      })
    ).json()) as { token: string };
    desk = await openClient(gw.url, sess.token);
    desk.send({ type: "client.hello", protocol: 1, deviceId: "dev-1", capabilities: [], roots: [] });
    desk.send({ type: "stream.resume" });
    await delay(250);
  }, 120_000);

  afterAll(async () => {
    await desk?.close();
    await gw?.close();
    for (const tid of createdThreadIds) {
      await rt?.client.workflow.getHandle(spaceThreadWorkflowId("acme", spaceId, tid)).terminate("done").catch(() => undefined);
    }
    await rt?.client.workflow.getHandle(harnessKey).terminate("done").catch(() => undefined);
    await rt?.shutdown();
    await closeSpace?.();
    await db?.close();
    await stub?.close();
  }, 60_000);

  it("1. 6-фазный цикл с итерацией исправления, page.progress, tool.finished.artifact.page и парой .html + .report.json", async () => {
    desk.send({ type: "user.message", clientMessageId: `page-u1-${tag}`, text: "Собери дашборд продаж" });
    await until(async () => (await eventsFor(harnessKey)).some((e) => e.type === "assistant.message"), 110_000);

    const streamEvents = await eventsFor(harnessKey);
    const progressPhases = streamEvents
      .filter((e): e is Extract<StreamEvent, { type: "page.progress" }> => e.type === "page.progress")
      .map((e) => e.phase);
    expect(progressPhases).toEqual(
      expect.arrayContaining(["analyze", "plan", "generate", "check", "behavior", "visual", "snapshot", "done"]),
    );

    const finished = streamEvents.find(
      (e): e is Extract<StreamEvent, { type: "tool.finished" }> => e.type === "tool.finished" && e.tool === "page.create@1",
    );
    expect(finished).toBeDefined();
    expect(finished?.artifact?.mediaType).toBe("text/html");
    expect(finished?.artifact?.page).toMatchObject({
      status: "passed",
      electron: "45.7.0",
      kind: "dashboard",
    });
    expect(finished?.artifact?.page?.reportPath).toContain(".report.json");
    savedHtmlPath = finished!.artifact!.path;

    // Verify grants for this child run were revoked after completion.
    const childRunId1 = streamEvents.find((e): e is Extract<StreamEvent, { type: "page.progress" }> => e.type === "page.progress")?.runId;
    expect(childRunId1).toBeTruthy();
    const activeGrants = await db.as("acme", "personal:user:42", (q) =>
      q.query<{ n: number }>("SELECT count(*)::int AS n FROM grants WHERE run_id = $1 AND revoked_at IS NULL", [childRunId1]),
    );
    expect(activeGrants.rows[0]?.n).toBe(0);
  }, 120_000);

  it("2. Режим revise загружает существующий артефакт по временному гранту и сохраняет обновлённую пару", async () => {
    expect(savedHtmlPath).toContain(".html");
    const beforeCount = (await eventsFor(harnessKey)).filter((e) => e.type === "assistant.message").length;
    desk.send({ type: "user.message", clientMessageId: `page-u2-${tag}`, text: "доработай заголовок дашборда" });
    await until(
      async () => (await eventsFor(harnessKey)).filter((e) => e.type === "assistant.message").length > beforeCount,
      110_000,
    );

    const allEvents2 = await eventsFor(harnessKey);
    const finishedEvents = allEvents2.filter(
      (e): e is Extract<StreamEvent, { type: "tool.finished" }> => e.type === "tool.finished" && e.tool === "page.create@1",
    );
    expect(finishedEvents.length).toBeGreaterThanOrEqual(2);
    expect(finishedEvents[finishedEvents.length - 1]?.artifact?.path).toContain("sales-q2-v2.html");

    const progress2 = allEvents2.filter((e): e is Extract<StreamEvent, { type: "page.progress" }> => e.type === "page.progress");
    const childRunId2 = progress2[progress2.length - 1]?.runId;
    expect(childRunId2).toBeTruthy();
    const activeGrants = await db.as("acme", "personal:user:42", (q) =>
      q.query<{ n: number }>("SELECT count(*)::int AS n FROM grants WHERE run_id = $1 AND revoked_at IS NULL", [childRunId2]),
    );
    expect(activeGrants.rows[0]?.n).toBe(0);
  }, 120_000);

  it("3. Делегирование из общего Space сохраняет артефакт в shared Space и гасит гранты", async () => {
    desk.send({ type: "threads.create", requestId: `tc-${tag}`, spaceId, title: "Поток дашбордов" });
    const created = (await desk.waitFor(
      (m) => m.type === "thread.created" && m.requestId === `tc-${tag}`,
    )) as Extract<ServerMessage, { type: "thread.created" }>;
    const threadId = created.thread.id;
    createdThreadIds.push(threadId);
    desk.send({ type: "space.subscribe", spaceId, threadId });
    await delay(200);

    desk.send({
      type: "user.message",
      clientMessageId: `page-sp-${tag}`,
      spaceId,
      threadId,
      text: "@supplier-monitor собери Командный дашборд продаж",
      mentions: ["agent:supplier-monitor"],
    });
    const spaceStreamKey = spaceThreadWorkflowId("acme", spaceId, threadId);
    await until(async () => (await eventsFor(spaceStreamKey)).some((e) => e.type === "assistant.message"), 110_000);

    const spaceEvents = await eventsFor(spaceStreamKey);
    const spaceFinished = spaceEvents.find(
      (e): e is Extract<StreamEvent, { type: "tool.finished" }> => e.type === "tool.finished" && e.tool === "page.create@1",
    );
    expect(spaceFinished?.artifact?.page?.status).toBe("passed");

    const activeSharedGrants = await db.as("acme", `shared:${spaceId}`, (q) =>
      q.query<{ n: number }>("SELECT count(*)::int AS n FROM grants WHERE revoked_at IS NULL"),
    );
    expect(activeSharedGrants.rows[0]?.n).toBe(0);
  }, 120_000);

  it("4. Отмена родительского запуска отменяет page-builder и гарантированно гасит гранты", async () => {
    const seenChildRunIds = new Set(
      (await eventsFor(harnessKey))
        .filter((e): e is Extract<StreamEvent, { type: "page.progress" }> => e.type === "page.progress")
        .map((e) => e.runId),
    );
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    heldTurnEntered = enteredResolve;
    holdNextBuilderTurn = true;

    desk.send({ type: "user.message", clientMessageId: `page-cancel-${tag}`, text: "отмени меня" });
    await entered;

    const newChild = (await eventsFor(harnessKey)).find(
      (e): e is Extract<StreamEvent, { type: "page.progress" }> => e.type === "page.progress" && !seenChildRunIds.has(e.runId),
    );
    expect(newChild?.runId).toBeTruthy();

    desk.send({ type: "task.cancel", taskId: newChild!.runId });

    await until(async () => {
      const ev = await eventsFor(harnessKey);
      return ev.some((e) => e.type === "page.progress" && e.runId === newChild!.runId && e.phase === "failed");
    }, 30_000);

    const activeGrants = await db.as("acme", "personal:user:42", (q) =>
      q.query<{ n: number }>("SELECT count(*)::int AS n FROM grants WHERE run_id = $1 AND revoked_at IS NULL", [newChild!.runId]),
    );
    expect(activeGrants.rows[0]?.n).toBe(0);
  }, 60_000);
});
