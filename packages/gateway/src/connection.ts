import { randomUUID } from "node:crypto";
import {
  parseClientMessage,
  toShownMessages,
  type ClientMessage,
  type DeviceCall,
  type ErrorCode,
  type ServerMessage,
  type StreamEvent,
} from "@megabrain/contracts";
import type { SessionTokenClaims } from "@megabrain/contracts/cortex";
import type { DeviceBridge, PresenceRegistry, SpacePresenceRegistry, StreamHub } from "@megabrain/stream";
import { harnessWorkflowId, spaceThreadWorkflowId } from "@megabrain/workflows";
import { ApprovalRejectedError, ConversationError, type RuntimePort } from "./runtime-port.js";
import type { SpaceAccessPort } from "./space-access.js";
import { FilesError, type FilesPort } from "./space-files.js";

/** Транспорт одного соединения: отправить сообщение и закрыть. Под ним — WebSocket. */
export interface ClientSocket {
  send(message: ServerMessage): void;
  close(code: number, reason: string): void;
}

export interface ConnectionDeps {
  readonly runtime: RuntimePort;
  readonly hub: StreamHub;
  readonly presence: PresenceRegistry;
  readonly bridge: DeviceBridge;
  readonly gatewayId: string;
  /** Подписка на адресные `device.call` устройства; возвращает отписку. */
  readonly subscribeDeviceCalls: (deviceId: string, onCall: (call: DeviceCall) => void) => Promise<() => void>;
  /** Файлы пространства владельца и общих Space; без Space-сервиса `files.*` получают `unavailable`. */
  readonly files?: FilesPort;
  /** Проверка членства и ролей участников общих пространств (через cortex + кэш). */
  readonly spaceAccess?: SpaceAccessPort;
  /** Присутствие участников в общих пространствах. */
  readonly spacePresence?: SpacePresenceRegistry;
  /** Предел размера результата локального инструмента, байт (спека `device-tools-bridge`). */
  readonly maxDeviceResultBytes?: number;
  /** Как часто продлевать запись присутствия, мс. */
  readonly presenceRefreshMs?: number;
  readonly now?: () => number;
}

export const CLOSE_AUTH_EXPIRED = 4401;
export const CLOSE_REVOKED = 4403;

/**
 * Одно соединение клиента (спека `client-gateway`, `collaborative-spaces`). Состояния диалога здесь нет: всё в Temporal и Redis,
 * поэтому соединение может обслуживать любой экземпляр шлюза («Шлюз без состояния диалога»).
 */
export class ClientConnection {
  readonly id = randomUUID();
  private deviceId: string | undefined;
  private readonly subscriptions = new Map<string, () => void>();
  private readonly spaceRefs = new Map<string, Set<string>>();
  private unsubscribeDevice: (() => void) | undefined;
  private presenceTimer: NodeJS.Timeout | undefined;
  private spacePresenceTimer: NodeJS.Timeout | undefined;
  private expiryTimer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(
    private readonly socket: ClientSocket,
    readonly claims: SessionTokenClaims,
    private readonly deps: ConnectionDeps,
  ) {
    const now = deps.now ?? Date.now;
    // Токен истёк при открытом соединении — сообщения больше не принимаются (спека «Токен истёк во время сессии»).
    const ms = claims.exp * 1000 - now();
    this.expiryTimer = setTimeout(() => this.terminate(CLOSE_AUTH_EXPIRED, "auth_expired", "session token expired, sign in again"), Math.max(0, ms));
    this.expiryTimer.unref?.();
  }

  get tenant(): string {
    return this.claims.tenant;
  }
  get userId(): string {
    return this.claims.sub;
  }
  get harnessId(): string {
    return harnessWorkflowId(this.tenant, this.userId);
  }
  get device(): string | undefined {
    return this.deviceId;
  }

  private error(code: ErrorCode, message: string, ref?: string): void {
    this.socket.send({ type: "error", code, message, ...(ref ? { ref } : {}) });
  }

  /** Сырое сообщение клиента. */
  async onMessage(raw: string): Promise<void> {
    if (this.closed) return;
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      this.socket.send(parsed.error); // соединение остаётся открытым
      return;
    }
    try {
      await this.handle(parsed.message);
    } catch (e) {
      this.error("internal", e instanceof Error ? e.message : "internal error", parsed.message.type);
    }
  }

  private async handle(m: ClientMessage): Promise<void> {
    switch (m.type) {
      case "client.hello":
        return this.onHello(m);
      case "user.message": {
        if (m.spaceId) {
          if (!m.threadId) {
            this.error("invalid_message", "threadId is required for space messages", m.type);
            return;
          }
          const member = await this.requireSpaceMember(m.spaceId, m.type, true);
          if (!member) return;
          const ok = await this.deps.runtime.sendSpaceMessage(this.tenant, m.spaceId, m.threadId, {
            clientMessageId: m.clientMessageId,
            userId: this.userId,
            userName: this.userId,
            text: m.text,
            ...(m.attachments?.length ? { attachments: m.attachments } : {}),
            ...(m.mentions?.length ? { mentions: m.mentions } : {}),
          });
          if (!ok) this.error("not_found", "space thread not found", m.type);
          return;
        }
        // Адресат — только harness из проверенного токена; значения из тела сообщения не используются.
        const ok = await this.deps.runtime.sendUserMessage(this.tenant, this.userId, {
          clientMessageId: m.clientMessageId,
          text: m.text,
          ...(m.attachments?.length ? { attachments: m.attachments } : {}),
          ...(this.deviceId ? { deviceId: this.deviceId } : {}),
        });
        if (!ok) this.error("unavailable", "personal agent is not provisioned yet", m.type);
        return;
      }
      case "approval.decision":
        return this.onDecision(m.requestId, m.decisionId, m.decision);
      case "task.cancel":
      case "task.pause": {
        const r = await this.deps.runtime.controlTask(
          this.tenant,
          this.userId,
          m.taskId,
          m.type === "task.cancel" ? "cancel" : "pause",
          async (spaceId) => (await this.deps.spaceAccess?.getMember(this.tenant, spaceId, this.userId))?.role,
        );
        if (r === "forbidden" || r === "not_found") this.error(r === "forbidden" ? "forbidden" : "not_found", `task ${m.taskId} is not yours or does not exist`, m.type);
        return;
      }
      case "stream.resume":
        return this.onResume(m.cursor);
      case "space.subscribe":
        return this.onSpaceSubscribe(m);
      case "space.unsubscribe":
        return this.onSpaceUnsubscribe(m);
      case "threads.list":
      case "threads.create":
      case "threads.read":
        return this.onThreads(m);
      case "artifacts.pin":
        return this.onArtifactsPin(m);
      case "device.result":
        return this.onDeviceResult(m);
      case "files.list":
      case "files.upload":
      case "files.upload.confirm":
      case "files.download":
      case "files.write":
      case "files.delete":
        return this.onFiles(m);
      case "conversations.list":
      case "conversations.read":
      case "conversations.switch":
        return this.onConversations(m);
    }
  }

  private async requireSpaceMember(spaceId: string, ref: string, write = false) {
    const access = this.deps.spaceAccess;
    if (!access) {
      this.error("unavailable", "shared spaces are not configured", ref);
      return undefined;
    }
    const member = await access.getMember(this.tenant, spaceId, this.userId);
    if (!member) {
      this.error("forbidden", "not a member of this space", ref);
      return undefined;
    }
    if (write && member.role === "viewer") {
      this.error("forbidden", "viewer role is read-only", ref);
      return undefined;
    }
    return member;
  }

  private async onSpaceSubscribe(m: Extract<ClientMessage, { type: "space.subscribe" }>): Promise<void> {
    const member = await this.requireSpaceMember(m.spaceId, m.type);
    if (!member) return;
    const streamKey = spaceThreadWorkflowId(this.tenant, m.spaceId, m.threadId);
    this.subscriptions.get(streamKey)?.();
    this.subscriptions.delete(streamKey);

    const send = (e: StreamEvent): void => this.socket.send(e);
    let sub = await this.deps.hub.subscribe(streamKey, m.cursor, send);
    if (sub.stale) {
      const last = await this.deps.hub.lastCursor(streamKey);
      const snap = await this.spaceThreadSnapshotWhenReady(m.spaceId, m.threadId);
      this.socket.send({
        type: "stream.snapshot",
        cursor: last ?? "0-0",
        spaceId: m.spaceId,
        threadId: m.threadId,
        messages: snap ? [...snap.messages] : [],
        pendingApprovals: [],
        tasks: [],
      });
      sub = await this.deps.hub.subscribe(streamKey, last, send);
      if (sub.stale) return;
    }
    this.subscriptions.set(streamKey, sub.unsubscribe);

    let refs = this.spaceRefs.get(m.spaceId);
    if (!refs) {
      refs = new Set();
      this.spaceRefs.set(m.spaceId, refs);
    }
    refs.add(streamKey);

    if (this.deps.spacePresence) {
      const ts = (this.deps.now ?? Date.now)();
      await this.deps.spacePresence.join(this.tenant, m.spaceId, {
        userId: this.userId,
        gatewayId: this.deps.gatewayId,
        connectionId: this.id,
        joinedAt: ts,
        updatedAt: ts,
      });
      if (!this.spacePresenceTimer) {
        this.spacePresenceTimer = setInterval(() => {
          for (const spaceId of this.spaceRefs.keys()) {
            void this.deps.spacePresence?.touch(this.tenant, spaceId, this.userId, this.id).catch(() => undefined);
          }
        }, this.deps.presenceRefreshMs ?? 20_000);
        this.spacePresenceTimer.unref?.();
      }
    }
  }

  private async onSpaceUnsubscribe(m: Extract<ClientMessage, { type: "space.unsubscribe" }>): Promise<void> {
    const streamKey = spaceThreadWorkflowId(this.tenant, m.spaceId, m.threadId);
    this.subscriptions.get(streamKey)?.();
    this.subscriptions.delete(streamKey);
    const refs = this.spaceRefs.get(m.spaceId);
    if (refs) {
      refs.delete(streamKey);
      if (refs.size === 0) {
        this.spaceRefs.delete(m.spaceId);
        if (this.deps.spacePresence) {
          await this.deps.spacePresence.leave(this.tenant, m.spaceId, this.userId, this.id).catch(() => undefined);
        }
      }
    }
  }

  private async onThreads(m: Extract<ClientMessage, { type: `threads.${string}` }>): Promise<void> {
    const isWrite = m.type === "threads.create";
    const member = await this.requireSpaceMember(m.spaceId, m.requestId, isWrite);
    if (!member) return;
    if (m.type === "threads.list") {
      const threads = await this.deps.runtime.listSpaceThreads(this.tenant, m.spaceId);
      this.socket.send({ type: "threads.listing", requestId: m.requestId, spaceId: m.spaceId, threads: threads.slice(0, 500) });
      return;
    }
    if (m.type === "threads.create") {
      const thread = await this.deps.runtime.createSpaceThread(this.tenant, m.spaceId, this.userId, m.title);
      this.socket.send({ type: "thread.created", requestId: m.requestId, thread });
      return;
    }
    const snap = await this.spaceThreadSnapshotWhenReady(m.spaceId, m.threadId);
    if (!snap) {
      this.error("not_found", "thread not found", m.requestId);
      return;
    }
    this.socket.send({
      type: "thread.transcript",
      requestId: m.requestId,
      spaceId: m.spaceId,
      threadId: m.threadId,
      messages: [...snap.messages].slice(-1000),
    });
  }

  private async onArtifactsPin(m: Extract<ClientMessage, { type: "artifacts.pin" }>): Promise<void> {
    const files = this.deps.files;
    if (!files?.pinArtifact) {
      this.error("unavailable", "space service is not configured", m.requestId);
      return;
    }
    const member = await this.requireSpaceMember(m.spaceId, m.requestId, true);
    if (!member) return;
    try {
      const res = await files.pinArtifact(this.tenant, this.userId, {
        spaceId: m.spaceId,
        artifactId: m.artifactId,
        pinned: m.pinned,
        ...(m.tags !== undefined ? { tags: m.tags } : {}),
      });
      this.socket.send({
        type: "artifact.pinned",
        requestId: m.requestId,
        spaceId: m.spaceId,
        ...res,
      });
    } catch (e) {
      if (e instanceof FilesError) this.error(e.code, e.message, m.requestId);
      else this.error("internal", e instanceof Error ? e.message : "internal error", m.requestId);
    }
  }

  /** Диалоги harness'а владельца (спека «Список и переключение диалогов»): ответ с тем же `requestId`. */
  private async onConversations(m: Extract<ClientMessage, { type: `conversations.${string}` }>): Promise<void> {
    try {
      if (m.type === "conversations.list") {
        const snap = await this.snapshotWhenReady();
        if (!snap) {
          this.error("unavailable", "personal agent is not provisioned yet", m.requestId);
          return;
        }
        const currentId = snap.conversationId ?? "current";
        const conversations = snap.conversations ?? [{ id: currentId, title: "", updatedAt: new Date().toISOString(), messageCount: toShownMessages(snap.messages).length }];
        this.socket.send({ type: "conversations.listing", requestId: m.requestId, currentId, conversations: conversations.slice(0, 500) });
        return;
      }
      if (m.type === "conversations.read") {
        const r = await this.deps.runtime.conversation(this.tenant, this.userId, { kind: "read", conversationId: m.conversationId });
        this.socket.send({ type: "conversations.transcript", requestId: m.requestId, conversationId: r.conversationId, messages: [...r.messages] });
        return;
      }
      const r = await this.deps.runtime.conversation(this.tenant, this.userId, { kind: "switch", ...(m.conversationId ? { conversationId: m.conversationId } : {}) });
      this.socket.send({ type: "conversations.switched", requestId: m.requestId, conversationId: r.conversationId, messages: [...r.messages] });
    } catch (e) {
      if (e instanceof ConversationError) this.error(e.code, e.message, m.requestId);
      else this.error("internal", e instanceof Error ? e.message : "internal error", m.requestId);
    }
  }

  /** Файлы пространства владельца или общего Space: ответ с тем же `requestId`, ошибка — `error` с `ref = requestId`. */
  private async onFiles(m: Extract<ClientMessage, { type: `files.${string}` }>): Promise<void> {
    const files = this.deps.files;
    if (!files) {
      this.error("unavailable", "space service is not configured", m.requestId);
      return;
    }
    if (m.spaceId) {
      const isWrite = m.type === "files.upload" || m.type === "files.upload.confirm" || m.type === "files.write" || m.type === "files.delete";
      const member = await this.requireSpaceMember(m.spaceId, m.requestId, isWrite);
      if (!member) return;
    }
    try {
      switch (m.type) {
        case "files.list":
          this.socket.send({
            type: "files.listing",
            requestId: m.requestId,
            files: m.spaceId ? await files.list(this.tenant, this.userId, m.prefix, m.spaceId) : await files.list(this.tenant, this.userId, m.prefix),
          });
          return;
        case "files.upload": {
          const up = await files.beginUpload(this.tenant, this.userId, {
            requestId: m.requestId,
            name: m.name,
            size: m.size,
            ...(m.spaceId ? { spaceId: m.spaceId } : {}),
          });
          this.socket.send({ type: "files.upload.ready", requestId: m.requestId, ...up });
          return;
        }
        case "files.upload.confirm": {
          const file = await files.confirmUpload(this.tenant, this.userId, {
            uploadId: m.uploadId,
            size: m.size,
            sha256: m.sha256,
            ...(m.text ? { text: m.text } : {}),
            ...(m.spaceId ? { spaceId: m.spaceId } : {}),
          });
          this.socket.send({ type: "files.uploaded", requestId: m.requestId, file });
          return;
        }
        case "files.download":
          this.socket.send({
            type: "files.download.ready",
            requestId: m.requestId,
            ...(m.spaceId ? await files.downloadUrl(this.tenant, this.userId, m.path, m.spaceId) : await files.downloadUrl(this.tenant, this.userId, m.path)),
          });
          return;
        case "files.write": {
          if (!files.writeFile) {
            this.error("unavailable", "file writing is not configured", m.requestId);
            return;
          }
          const file = await files.writeFile(this.tenant, this.userId, {
            path: m.path,
            content: m.content,
            ...(m.mediaType ? { mediaType: m.mediaType } : {}),
            ...(m.spaceId ? { spaceId: m.spaceId } : {}),
          });
          this.socket.send({ type: "files.written", requestId: m.requestId, file });
          return;
        }
        case "files.delete":
          if (m.spaceId) await files.deleteFile(this.tenant, this.userId, m.path, m.spaceId);
          else await files.deleteFile(this.tenant, this.userId, m.path);
          this.socket.send({ type: "files.deleted", requestId: m.requestId, path: m.path });
          return;
      }
    } catch (e) {
      if (e instanceof FilesError) this.error(e.code, e.message, m.requestId);
      else this.error("internal", e instanceof Error ? e.message : "internal error", m.requestId);
    }
  }

  private async onHello(m: Extract<ClientMessage, { type: "client.hello" }>): Promise<void> {
    // Устройство — только то, для которого выпущен токен (спека «Соединение привязано к зарегистрированному устройству»).
    if (!this.claims.device_id) {
      if (m.capabilities.length > 0 || m.roots.length > 0) {
        this.error("device_mismatch", "session token has no registered device, local tools are not available", m.type);
      }
      return;
    }
    if (m.deviceId !== this.claims.device_id) {
      this.error("device_mismatch", "deviceId does not match the session token", m.type);
      return;
    }
    const first = this.deviceId === undefined;
    this.deviceId = m.deviceId;
    await this.deps.presence.announce(this.tenant, this.userId, {
      deviceId: m.deviceId,
      capabilities: m.capabilities,
      roots: m.roots,
      gatewayId: this.deps.gatewayId,
      connectionId: this.id,
      updatedAt: (this.deps.now ?? Date.now)(),
    });
    if (first) {
      this.unsubscribeDevice = await this.deps.subscribeDeviceCalls(m.deviceId, (call) => this.socket.send(call));
      this.presenceTimer = setInterval(() => {
        if (this.deviceId) void this.deps.presence.touch(this.tenant, this.userId, this.deviceId, this.id).catch(() => undefined);
      }, this.deps.presenceRefreshMs ?? 20_000);
      this.presenceTimer.unref?.();
      // Адресат переподключился, пока вызов ждёт ответа: отправить ему неотвеченные вызовы ещё раз.
      for (const call of await this.deps.bridge.pendingFor(m.deviceId)) this.socket.send(call);
    }
  }

  private async onDecision(requestId: string, decisionId: string, decision: "approve" | "reject"): Promise<void> {
    const workflowId = requestId.split("|")[0];
    if (!workflowId) {
      this.error("not_found", "unknown approval request", "approval.decision");
      return;
    }
    try {
      await this.deps.runtime.decideApproval(workflowId, { requestId, decisionId, decision, userId: this.userId });
    } catch (e) {
      if (e instanceof ApprovalRejectedError) {
        this.error("conflict", "approval request is already decided, withdrawn or not addressed to you", "approval.decision");
        return;
      }
      this.error("timeout", "approval decision was not confirmed in time, retry", "approval.decision");
    }
  }

  private async onResume(cursor: string | undefined): Promise<void> {
    this.subscriptions.get(this.harnessId)?.();
    this.subscriptions.delete(this.harnessId);
    const send = (e: StreamEvent): void => this.socket.send(e);
    let sub = await this.deps.hub.subscribe(this.harnessId, cursor, send);
    if (sub.stale) {
      // Курсор старше хранимого: снимок из workflow вместо молчаливого пропуска (спека «Курсор за пределами хранимого потока»).
      const last = await this.deps.hub.lastCursor(this.harnessId);
      const snap = await this.snapshotWhenReady();
      this.socket.send({
        type: "stream.snapshot",
        cursor: last ?? "0-0",
        messages: toShownMessages(snap?.messages ?? []),
        pendingApprovals: (snap?.pendingApprovals ?? []).map((p) => ({ requestId: p.requestId, tool: p.tool, args: p.args, runId: this.harnessId, scope: p.scope })),
        tasks: [],
      });
      sub = await this.deps.hub.subscribe(this.harnessId, last, send);
      if (sub.stale) return;
    }
    this.subscriptions.set(this.harnessId, sub.unsubscribe);
  }

  private async snapshotWhenReady() {
    for (let i = 0; i < 20; i += 1) {
      const s = await this.deps.runtime.snapshot(this.harnessId);
      if (!s || s.ready) return s;
      await new Promise((r) => setTimeout(r, 250));
    }
    return this.deps.runtime.snapshot(this.harnessId);
  }

  private async spaceThreadSnapshotWhenReady(spaceId: string, threadId: string) {
    for (let i = 0; i < 20; i += 1) {
      const s = await this.deps.runtime.spaceThreadSnapshot(this.tenant, spaceId, threadId);
      if (!s || s.ready) return s;
      await new Promise((r) => setTimeout(r, 250));
    }
    return this.deps.runtime.spaceThreadSnapshot(this.tenant, spaceId, threadId);
  }

  private async onDeviceResult(m: Extract<ClientMessage, { type: "device.result" }>): Promise<void> {
    if (!this.deviceId) return;
    // Принимается только от адресата и только один раз (спека `device-tools-bridge`).
    const pending = await this.deps.bridge.take(m.callId, { tenant: this.tenant, userId: this.userId, deviceId: this.deviceId });
    if (!pending) return;
    let outcome: unknown;
    if (!m.ok) {
      outcome = { ok: false, error: { code: m.error.code, message: m.error.message } };
    } else if (Buffer.byteLength(JSON.stringify(m.result ?? null), "utf8") > (this.deps.maxDeviceResultBytes ?? 512 * 1024)) {
      // Крупный результат через диалог не идёт: целый документ — через fs.upload (спека «Крупные файлы не идут через диалог»).
      outcome = { ok: false, error: { code: "too_large", message: "device result is too large; use fs.upload for whole documents" } };
    } else {
      outcome = { ok: true, output: m.result };
    }
    await this.deps.runtime.completeDeviceCall(pending.workflowId, pending.activityId, outcome);
  }

  /** Закрыть подписки отозванного/архивированного Space, сохраняя соединение для личного harness. */
  async revokeSpace(spaceId: string, reason: string): Promise<number> {
    if (this.closed) return 0;
    const refs = this.spaceRefs.get(spaceId);
    if (!refs || refs.size === 0) return 0;
    let count = 0;
    for (const streamKey of refs) {
      this.subscriptions.get(streamKey)?.();
      this.subscriptions.delete(streamKey);
      count += 1;
    }
    this.spaceRefs.delete(spaceId);
    if (this.deps.spacePresence) {
      await this.deps.spacePresence.leave(this.tenant, spaceId, this.userId, this.id).catch(() => undefined);
    }
    this.error("forbidden", reason, "space.subscribe");
    return count;
  }

  /** Закрыть соединение с ошибкой (истёк токен, отозвано устройство). */
  terminate(code: number, errorCode: ErrorCode, message: string): void {
    if (this.closed) return;
    this.error(errorCode, message);
    this.socket.close(code, errorCode);
    void this.dispose();
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.expiryTimer);
    clearInterval(this.presenceTimer);
    clearInterval(this.spacePresenceTimer);
    for (const unsub of this.subscriptions.values()) unsub();
    this.subscriptions.clear();
    const spaceIds = [...this.spaceRefs.keys()];
    this.spaceRefs.clear();
    this.unsubscribeDevice?.();
    if (this.deviceId) await this.deps.presence.leave(this.tenant, this.userId, this.deviceId, this.id).catch(() => undefined);
    if (this.deps.spacePresence) {
      for (const spaceId of spaceIds) {
        await this.deps.spacePresence.leave(this.tenant, spaceId, this.userId, this.id).catch(() => undefined);
      }
    }
  }
}
