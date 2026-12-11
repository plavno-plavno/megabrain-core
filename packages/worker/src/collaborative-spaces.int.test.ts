import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { S3BlobStore, ScriptedLanguageModel, type ScriptedReply } from "@megabrain/activities";
import { TokenVerifier } from "@megabrain/auth";
import type { ServerMessage } from "@megabrain/contracts";
import { KafkaEventPublisher, startStub, type RunningStub } from "@megabrain/cortex-stub";
import {
  CortexSpaceAccess,
  followSpaceRevocations,
  openClient,
  SpaceFiles,
  startGateway,
  TemporalRuntime,
  type Gateway,
  type TestClient,
} from "@megabrain/gateway";
import { buildSpaceServer, migrate, ObjectStore, SpaceDb } from "@megabrain/space";
import { DeviceRevocations, SpacePresenceRegistry, StreamHub } from "@megabrain/stream";
import { spaceThreadWorkflowId } from "@megabrain/workflows";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startCortexEventsConsumer } from "./cortex-events.js";
import { createRuntime, type Runtime } from "./runtime.js";

const s3 = {
  endpoint: "http://127.0.0.1:18333",
  bucket: "megabrain",
  accessKeyId: "megabrain",
  secretAccessKey: "megabrain-dev-secret",
  prefix: `test/${process.pid}-${Date.now()}/`,
};

const names = (o: LanguageModelV4CallOptions) => (o.tools ?? []).map((t) => ("name" in t ? t.name : ""));
const callId = () => `c-${randomUUID().slice(0, 6)}`;

describe("collaborative-spaces: сквозной сценарий MVP Space на стенде", () => {
  const tag = randomUUID().slice(0, 8);
  const spaceId = `spc-mvp-${tag}`;
  const fileName = `brief-${tag}.txt`;
  const fileContent = `Бриф проекта ${tag}: ключевые метрики Q4`;

  let stub: RunningStub;
  let db: SpaceDb;
  let closeSpace: () => Promise<void>;
  let spaceUrl: string;
  let rt: Runtime;
  let consumer: { close(): Promise<void> };
  let gw: Gateway;
  let stopRevFeed: () => Promise<void>;
  let spacePresence: SpacePresenceRegistry;

  let ownerClient: TestClient;
  let editorClient: TestClient;
  let viewerClient: TestClient;

  let llmCalls = 0;
  const observedToolSets: string[][] = [];
  const createdThreadIds: string[] = [];

  const model = new ScriptedLanguageModel((o): ScriptedReply => {
    llmCalls += 1;
    observedToolSets.push(names(o));
    const last = o.prompt[o.prompt.length - 1];
    if (last?.role === "user") {
      return { toolCalls: [{ id: callId(), name: "space_read_1", input: { path: `inbox/${fileName}` } }] };
    }
    const raw = JSON.stringify(last);
    if (raw.includes(fileContent)) {
      return {
        toolCalls: [
          {
            id: callId(),
            name: "space_save_artifact_1",
            input: { name: "summary.md", title: "Сводка MVP", content: "Итоги анализа готовы" },
          },
        ],
      };
    }
    if (raw.includes("artifacts/")) {
      return { text: ["Готово: сводка сохранена"] };
    }
    return { text: ["Готово"] };
  });

  const until = async (fn: () => Promise<boolean> | boolean, ms = 30_000) => {
    const deadline = Date.now() + ms;
    while (!(await fn())) {
      if (Date.now() > deadline) throw new Error("timeout");
      await delay(100);
    }
  };

  beforeAll(async () => {
    await migrate("postgres://temporal:temporal@127.0.0.1:15432/megabrain");
    stub = await startStub((c) => {
      c.toolRisk["fs.read@1"] = "read";
      const v8 = c.agents["supplier-monitor"]?.versions["8"];
      if (v8) {
        v8.tools = [{ ref: "registry:space.read@1" }, { ref: "registry:space.save_artifact@1" }, { ref: "registry:fs.read@1" }];
      }
      for (const uid of ["user:owner", "user:editor", "user:viewer"]) {
        c.users[uid] = {
          status: "active",
          roles: ["employee"],
          email: `${uid.replace(":", "-")}@acme.test`,
          phone: null,
          preferredChannel: null,
          mailbox: null,
          canRun: ["harness", "supplier-monitor"],
          deniedTools: [],
        };
      }
      c.spaces[spaceId] = {
        title: "MVP Space",
        status: "active",
        quotaBytes: 500 * 1024 * 1024,
        members: { "user:owner": "owner", "user:editor": "editor", "user:viewer": "viewer" },
        agents: ["supplier-monitor"],
        connections: [],
      };
    });

    db = new SpaceDb("postgres://megabrain_space:megabrain_space@127.0.0.1:15432/megabrain");
    const objects = new ObjectStore({
      bucket: s3.bucket,
      config: { endpoint: s3.endpoint, credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } },
    });
    const space = buildSpaceServer({
      db,
      objects,
      verifier: new TokenVerifier({ cortexUrl: stub.baseUrl }),
      technicalTokens: [stub.technicalToken],
    });
    await space.listen({ port: 0, host: "127.0.0.1" });
    spaceUrl = `http://127.0.0.1:${(space.server.address() as AddressInfo).port}`;
    closeSpace = () => space.close();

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

    rt = await createRuntime(
      {
        temporalAddress: "127.0.0.1:7233",
        namespace: "acme",
        buildId: "test",
        redisUrl: "redis://127.0.0.1:16379",
        cortexUrl: stub.baseUrl,
        cortexToken: stub.technicalToken,
        technicalToken: stub.technicalToken,
        spaceUrl,
        s3,
        vault: { address: "http://127.0.0.1:18200", token: "dev-root" },
        mcpConnections: [],
        harnessTaskQueue: `harness-${tag}`,
        farmTaskQueue: `farm-${tag}`,
        unversioned: true,
      },
      { modelResolver: () => model },
    );
    void rt.run();

    consumer = await startCortexEventsConsumer(
      ["127.0.0.1:19092"],
      { client: rt.client, redis: rt.redis, revocations: new DeviceRevocations(rt.redis) },
      `space-mvp-${tag}`,
    );

    const spaceAccess = new CortexSpaceAccess(rt.cortex, rt.redis, 60, `mvp-sa-${tag}:`);
    spacePresence = new SpacePresenceRegistry(rt.redis, 60, `mvp-sp-${tag}:`);
    gw = await startGateway({
      runtime: new TemporalRuntime(rt.client, { spaceTaskQueue: `harness-${tag}` }),
      hub: new StreamHub(rt.stream, 200),
      presence: rt.presence,
      spacePresence,
      spaceAccess,
      bridge: rt.bridge,
      revocations: new DeviceRevocations(rt.redis),
      verifier: new TokenVerifier({ cortexUrl: stub.baseUrl }),
      gatewayId: `gw-mvp-${tag}`,
      files: new SpaceFiles(spaceUrl, async (t, u) => (await rt.permissions.get(`harness/${t}/${u}`)).token, {
        spaceToken: async (t, sId, u) => {
          const m = await spaceAccess.getMember(t, sId, u);
          if (!m) throw new Error("forbidden");
          return m.spaceToken;
        },
      }),
      subscribeDeviceCalls: async () => () => undefined,
    });
    const revSub = rt.redis.duplicate();
    const unsubRev = await followSpaceRevocations(gw, revSub);
    stopRevFeed = async () => {
      await unsubRev();
      revSub.disconnect();
    };

    const sessionTokenFor = async (userId: string) => {
      const res = await fetch(`${stub.baseUrl}/stub/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      return ((await res.json()) as { token: string }).token;
    };

    ownerClient = await openClient(gw.url, await sessionTokenFor("user:owner"));
    editorClient = await openClient(gw.url, await sessionTokenFor("user:editor"));
    viewerClient = await openClient(gw.url, await sessionTokenFor("user:viewer"));
  }, 120_000);

  afterAll(async () => {
    await ownerClient?.close();
    await editorClient?.close();
    await viewerClient?.close();
    await stopRevFeed?.();
    await gw?.close();
    for (const threadId of createdThreadIds) {
      await rt.client.workflow.getHandle(spaceThreadWorkflowId("acme", spaceId, threadId)).terminate("done").catch(() => undefined);
    }
    await consumer?.close();
    await rt?.shutdown();
    await closeSpace?.();
    await db?.close();
    await stub?.close();
  }, 60_000);

  it("общение без LLM, роли на файлы, @agent со вложением и без fs.*, pin артефакта и мгновенный отзыв участника", async () => {
    // 1. Thread creation and subscribing all members (+ presence).
    ownerClient.send({ type: "threads.create", requestId: "tc-1", spaceId, title: "MVP поток" });
    const created = (await ownerClient.waitFor((m) => m.type === "thread.created" && m.requestId === "tc-1")) as Extract<
      ServerMessage,
      { type: "thread.created" }
    >;
    const threadId = created.thread.id;
    createdThreadIds.push(threadId);

    for (const c of [ownerClient, editorClient, viewerClient]) {
      c.send({ type: "space.subscribe", spaceId, threadId });
    }
    await until(async () => (await spacePresence.list("acme", spaceId)).length === 3);

    // 2. Peer messaging without LLM and write denial for viewer.
    ownerClient.send({ type: "user.message", clientMessageId: "m-1", spaceId, threadId, text: "Привет команда!" });
    editorClient.send({ type: "user.message", clientMessageId: "m-2", spaceId, threadId, text: "Привет!" });
    for (const c of [ownerClient, editorClient, viewerClient]) {
      await c.waitFor((m) => m.type === "thread.message" && m.messageId === "m-1");
      await c.waitFor((m) => m.type === "thread.message" && m.messageId === "m-2");
    }
    expect(llmCalls).toBe(0);

    viewerClient.send({ type: "user.message", clientMessageId: "m-v", spaceId, threadId, text: "хочу написать" });
    const viewerMsgErr = await viewerClient.waitFor((m) => m.type === "error" && m.ref === "user.message");
    expect(viewerMsgErr).toMatchObject({ type: "error", code: "forbidden" });

    // 3. Role-based file access: editor uploads, viewer is read-only.
    const bytes = Buffer.from(fileContent, "utf8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    editorClient.send({ type: "files.upload", requestId: "fu-1", spaceId, name: fileName, size: bytes.length, mediaType: "text/plain" });
    const upReady = (await editorClient.waitFor((m) => m.type === "files.upload.ready" && m.requestId === "fu-1")) as Extract<
      ServerMessage,
      { type: "files.upload.ready" }
    >;
    const put = await fetch(upReady.url, { method: "PUT", body: bytes });
    expect(put.ok).toBe(true);

    editorClient.send({ type: "files.upload.confirm", requestId: "fc-1", spaceId, uploadId: upReady.uploadId, size: bytes.length, sha256 });
    await editorClient.waitFor((m) => m.type === "files.uploaded" && m.requestId === "fc-1");

    viewerClient.send({ type: "files.list", requestId: "fl-v", spaceId });
    const listing = (await viewerClient.waitFor((m) => m.type === "files.listing" && m.requestId === "fl-v")) as Extract<
      ServerMessage,
      { type: "files.listing" }
    >;
    expect(listing.files.map((f) => f.path)).toContain(`inbox/${fileName}`);

    viewerClient.send({ type: "files.download", requestId: "fd-v", spaceId, path: `inbox/${fileName}` });
    await viewerClient.waitFor((m) => m.type === "files.download.ready" && m.requestId === "fd-v");

    viewerClient.send({ type: "files.upload", requestId: "fu-v", spaceId, name: "bad.txt", size: 3 });
    viewerClient.send({ type: "files.delete", requestId: "fdel-v", spaceId, path: `inbox/${fileName}` });
    await viewerClient.waitFor((m) => m.type === "error" && m.code === "forbidden" && m.ref === "fu-v");
    await viewerClient.waitFor((m) => m.type === "error" && m.code === "forbidden" && m.ref === "fdel-v");

    // 4. Invoking @agent with an attachment: reads file from Space, saves artifact, fs.* is not granted.
    ownerClient.send({
      type: "user.message",
      clientMessageId: "m-agent",
      spaceId,
      threadId,
      text: `@supplier-monitor проанализируй inbox/${fileName}`,
      attachments: [`files:inbox/${fileName}`],
      mentions: ["agent:supplier-monitor"],
    });

    for (const c of [ownerClient, editorClient, viewerClient]) {
      const reply = (await c.waitFor(
        (m) => m.type === "assistant.message" && m.threadId === threadId && m.text.includes("Готово: сводка сохранена"),
        30_000,
      )) as Extract<ServerMessage, { type: "assistant.message" }>;
      expect(reply).toMatchObject({
        type: "assistant.message",
        spaceId,
        threadId,
        author: { kind: "agent", id: "supplier-monitor" },
      });
    }
    expect(llmCalls).toBeGreaterThan(0);
    for (const tools of observedToolSets) {
      expect(tools).not.toContain("fs_read_1");
      expect(tools).not.toContain("fs_read");
    }

    // 5. Pinning an artifact by owner and denying it for viewer.
    const artRow = await db.as("acme", `shared:${spaceId}`, async (q) => {
      const r = await q.query<{ id: string }>("SELECT id FROM artifacts ORDER BY created_at DESC LIMIT 1");
      return r.rows[0];
    });
    expect(artRow?.id).toBeDefined();

    viewerClient.send({ type: "artifacts.pin", requestId: "pin-v", spaceId, artifactId: artRow!.id, pinned: true });
    await viewerClient.waitFor((m) => m.type === "error" && m.code === "forbidden" && m.ref === "pin-v");

    ownerClient.send({ type: "artifacts.pin", requestId: "pin-o", spaceId, artifactId: artRow!.id, pinned: true, tags: ["mvp"] });
    const pinnedMsg = await ownerClient.waitFor((m) => m.type === "artifact.pinned" && m.requestId === "pin-o");
    expect(pinnedMsg).toMatchObject({
      type: "artifact.pinned",
      spaceId,
      artifactId: artRow!.id,
      pinned: true,
      pinnedBy: "user:owner",
      tags: ["mvp"],
    });

    // 6. Removing a member (space.member_removed) → revokes subscription and rejects new requests.
    const pub = new KafkaEventPublisher(["127.0.0.1:19092"]);
    const rmEvent = {
      id: `ev-${randomUUID()}`,
      time: new Date().toISOString(),
      tenant: "acme",
      pv: 99,
      type: "space.member_removed",
      spaceId,
      userId: "user:editor",
    };
    await fetch(`${stub.baseUrl}/stub/events`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rmEvent),
    });
    await pub.publish(rmEvent as never);
    await pub.close();

    await editorClient.waitFor((m) => m.type === "error" && m.code === "forbidden" && m.ref === "space.subscribe");
    await until(async () => !(await spacePresence.list("acme", spaceId)).some((p) => p.userId === "user:editor"));

    editorClient.send({ type: "space.subscribe", spaceId, threadId });
    await editorClient.waitFor((m) => m.type === "error" && m.code === "forbidden" && m.ref === "space.subscribe");
  }, 90_000);
});
