import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import WebSocket from "ws";
import { TokenVerifier } from "@megabrain/auth";
import type { ServerMessage } from "@megabrain/contracts";
import { startStub, type RunningStub, type StubConfig } from "@megabrain/cortex-stub";
import { DeviceBridge, DeviceRevocations, PresenceRegistry, RedisStreamPort, StreamHub } from "@megabrain/stream";
import type { ApprovalDecisionAck, ApprovalDecisionInput, ConversationResult, RunSnapshot } from "@megabrain/workflows";
import { ApprovalRejectedError, ConversationError, type RuntimePort } from "./runtime-port.js";
import { startGateway, type Gateway } from "./server.js";

/** Поддельный исполняющий контур: запоминает вызовы, ответы задаются в тесте. */
export class FakeRuntime implements RuntimePort {
  readonly messages: { tenant: string; userId: string; clientMessageId: string; text: string; deviceId?: string }[] = [];
  readonly decisions: { workflowId: string; input: ApprovalDecisionInput }[] = [];
  readonly controls: { taskId: string; command: string; userId: string }[] = [];
  readonly completed: { workflowId: string; activityId: string; result: unknown }[] = [];
  /** Задачи: ID → владелец. */
  readonly tasks = new Map<string, string>();
  /** Ожидающие запросы согласования: ID → согласующий. */
  readonly approvals = new Map<string, string>();
  harnessExists = true;
  snapshotValue: RunSnapshot | undefined;

  async sendUserMessage(tenant: string, userId: string, msg: { clientMessageId: string; text: string; deviceId?: string }) {
    this.messages.push({ tenant, userId, ...msg });
    return this.harnessExists;
  }
  async decideApproval(workflowId: string, input: ApprovalDecisionInput): Promise<ApprovalDecisionAck> {
    this.decisions.push({ workflowId, input });
    if (this.approvals.get(input.requestId) !== input.userId) throw new ApprovalRejectedError("not pending or not the approver");
    this.approvals.delete(input.requestId);
    return { requestId: input.requestId, outcome: input.decision === "approve" ? "approved" : "rejected", scope: "call" };
  }
  async controlTask(_tenant: string, userId: string, taskId: string, command: "cancel" | "pause") {
    const owner = this.tasks.get(taskId);
    if (!owner) return "not_found" as const;
    if (owner !== userId) return "forbidden" as const;
    this.controls.push({ taskId, command, userId });
    return "ok" as const;
  }
  async snapshot() {
    return this.snapshotValue;
  }
  readonly conversationCalls: { userId: string; action: unknown }[] = [];
  /** Ответ на операцию с диалогом; без него — `not_found`. */
  conversationResult: ConversationResult | ConversationError | undefined;
  async conversation(_tenant: string, userId: string, action: { kind: "switch"; conversationId?: string } | { kind: "read"; conversationId: string }) {
    this.conversationCalls.push({ userId, action });
    const r = this.conversationResult ?? new ConversationError("not_found", "unknown conversation");
    if (r instanceof ConversationError) throw r;
    return r;
  }
  async completeDeviceCall(workflowId: string, activityId: string, result: unknown) {
    this.completed.push({ workflowId, activityId, result });
    return "ok" as const;
  }
}

export interface TestGateway {
  readonly gateway: Gateway;
  readonly stub: RunningStub;
  readonly runtime: FakeRuntime;
  readonly stream: RedisStreamPort;
  readonly presence: PresenceRegistry;
  readonly bridge: DeviceBridge;
  readonly redis: Redis;
  /** Сессионный токен заглушки cortex для пользователя и устройства. */
  sessionToken(userId?: string, deviceId?: string): Promise<string>;
  /** Открывает соединение и копит входящие сообщения. */
  connect(token: string): Promise<TestClient>;
  /** Второй экземпляр шлюза на тех же Redis и cortex. */
  startAnother(): Promise<Gateway>;
  close(): Promise<void>;
}

export interface TestClient {
  readonly ws: WebSocket;
  readonly received: ServerMessage[];
  send(message: unknown): void;
  /** Ждёт сообщение, подходящее под условие. */
  waitFor(pred: (m: ServerMessage) => boolean, ms?: number): Promise<ServerMessage>;
  close(): Promise<void>;
}

export async function openClient(url: string, token: string): Promise<TestClient> {
  const ws = new WebSocket(url, ["megabrain.v1"], { headers: { authorization: `Bearer ${token}` } });
  const received: ServerMessage[] = [];
  ws.on("message", (d) => received.push(JSON.parse(d.toString()) as ServerMessage));
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
  return {
    ws,
    received,
    send: (m) => ws.send(typeof m === "string" ? m : JSON.stringify(m)),
    async waitFor(pred, ms = 5_000) {
      const deadline = Date.now() + ms;
      for (;;) {
        const hit = received.find(pred);
        if (hit) return hit;
        if (Date.now() > deadline) throw new Error(`message not received; got ${JSON.stringify(received)}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    },
    close: () =>
      new Promise((resolve) => {
        if (ws.readyState === ws.CLOSED) return resolve();
        ws.once("close", () => resolve());
        ws.close();
      }),
  };
}

/** Шлюз на Redis стенда (`MB_REDIS_URL`, по умолчанию 127.0.0.1:16379) с заглушкой cortex и `FakeRuntime`. */
export async function startTestGateway(runtime = new FakeRuntime(), stubOverrides?: (c: StubConfig) => void): Promise<TestGateway> {
  const url = process.env.MB_REDIS_URL ?? "redis://127.0.0.1:16379";
  const prefix = `test:${randomUUID().slice(0, 8)}:`;
  const redis = new Redis(url);
  const stub = await startStub(stubOverrides);
  const stream = new RedisStreamPort({ redis, keyPrefix: `${prefix}stream:` });
  const presence = new PresenceRegistry(redis, 60, `${prefix}presence:`);
  const bridge = new DeviceBridge(redis, `${prefix}device:`);
  const revocations = new DeviceRevocations(redis, 7200, `${prefix}revoked:`);
  const subscriber = redis.duplicate();
  const listeners = new Map<string, Set<(m: string) => void>>();
  subscriber.on("message", (channel: string, message: string) => listeners.get(channel)?.forEach((l) => l(message)));
  const hubs: StreamHub[] = [];
  const clients: TestClient[] = [];
  const gateways: Gateway[] = [];

  const make = async (): Promise<Gateway> => {
    const hub = new StreamHub(stream, 200);
    hubs.push(hub);
    const gw = await startGateway({
      runtime,
      hub,
      presence,
      bridge,
      revocations,
      verifier: new TokenVerifier({ cortexUrl: stub.baseUrl }),
      gatewayId: randomUUID(),
      async subscribeDeviceCalls(deviceId, onCall) {
        const ch = bridge.channel(deviceId);
        const fn = (m: string) => onCall(JSON.parse(m));
        if (!listeners.has(ch)) {
          listeners.set(ch, new Set());
          await subscriber.subscribe(ch);
        }
        listeners.get(ch)?.add(fn);
        return () => listeners.get(ch)?.delete(fn);
      },
    });
    gateways.push(gw);
    return gw;
  };
  const gateway = await make();

  return {
    gateway,
    stub,
    runtime,
    stream,
    presence,
    bridge,
    redis,
    async sessionToken(userId = "user:42", deviceId?: string) {
      const res = await fetch(`${stub.baseUrl}/stub/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId, ...(deviceId ? { deviceId } : {}) }),
      });
      return ((await res.json()) as { token: string }).token;
    },
    async connect(token) {
      const c = await openClient(gateway.url, token);
      clients.push(c);
      return c;
    },
    startAnother: make,
    async close() {
      for (const c of clients) await c.close().catch(() => undefined);
      for (const g of gateways) await g.close();
      for (const h of hubs) await h.close();
      subscriber.disconnect();
      const keys = await redis.keys(`${prefix}*`);
      if (keys.length) await redis.del(...keys);
      redis.disconnect();
      await stub.close();
    },
  };
}
