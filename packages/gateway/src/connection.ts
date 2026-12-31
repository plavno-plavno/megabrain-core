import { latency } from "./space-latency.js";
import { readThreadPage } from "./thread-history.js";
import { createHash, randomUUID } from "node:crypto";
import { CortexRefusedError } from "@megabrain/auth";
import {
  parseClientMessage,
  toShownMessages,
  type ClientMessage,
  type DeviceCall,
  type ErrorCode,
  type QuotaExceededDetail,
  type SearchHit,
  type ServerMessage,
  type ShownMessage,
  type StreamEvent,
} from "@megabrain/contracts";
import type { SessionTokenClaims, UserSpaceSummary } from "@megabrain/contracts/cortex";
import {
  inboxStream,
  emptyCategoryTotals,
  matchSpacesInMemory,
  type DeviceBridge,
  type IndexedEntityType,
  type PresenceRegistry,
  type SpaceActivityBus,
  type SpacePresenceRegistry,
  type StreamHub,
  type ThreadStatePort,
  type WorkspaceSearchStore,
} from "@megabrain/stream";
import { harnessWorkflowId, spaceThreadWorkflowId, type ThreadWindow } from "@megabrain/workflows";
import { ApprovalRejectedError, ConversationError, type RuntimePort } from "./runtime-port.js";
import type { SpaceAccessPort } from "./space-access.js";
import { FilesError, type FilesPort } from "./space-files.js";

/** Single-connection transport: send a message and close. Backed by WebSocket. */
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
  /** Subscribes to targeted `device.call` messages for a device; returns an unsubscribe function. */
  readonly subscribeDeviceCalls: (deviceId: string, onCall: (call: DeviceCall) => void) => Promise<() => void>;
  /** Files in the owner's space and shared Spaces; without the Space service, `files.*` returns `unavailable`. */
  readonly files?: FilesPort;
  /** Membership and role verification for shared space participants (via cortex + cache). */
  readonly spaceAccess?: SpaceAccessPort;
  /** Participant presence in shared spaces. */
  readonly spacePresence?: SpacePresenceRegistry;
  /** Lightweight projection of thread indices, read cursors, and Top-2 Watermark. */
  readonly threadState?: ThreadStatePort;
  /** Server-side global workspace search index (PostgreSQL FTS+trigram or in-memory store). */
  readonly workspaceSearch?: WorkspaceSearchStore;
  /** O(1) Space activity bus (message and read-receipt notifications). */
  readonly spaceActivity?: SpaceActivityBus;
  /** List of Space IDs accessible to the user for activity subscriptions and counter synchronization. */
  readonly listUserSpaces?: (tenant: string, userId: string) => Promise<string[]>;
  /** Size limit for a local tool result in bytes (spec `device-tools-bridge`). */
  readonly maxDeviceResultBytes?: number;
  /** How often to renew the presence record, ms. */
  readonly presenceRefreshMs?: number;
  readonly now?: () => number;
}

export const CLOSE_AUTH_EXPIRED = 4401;
export const CLOSE_REVOKED = 4403;

/**
 * Single client connection (specs `client-gateway`, `collaborative-spaces`). No dialog state is held here: everything lives in Temporal and Redis,
 * so any gateway instance can serve the connection ("Stateless dialog gateway").
 */
export class ClientConnection {
  readonly id = randomUUID();
  private deviceId: string | undefined;
  private readonly sentAt = new Map<string, number>();
  private readonly subscriptions = new Map<string, () => void>();
  private readonly spaceRefs = new Map<string, Set<string>>();
  private readonly activitySubs = new Map<string, () => void>();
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
    // Token expired while connection is open — messages are no longer accepted (spec "Token expired during session").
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

  private error(code: ErrorCode, message: string, ref?: string, quota?: QuotaExceededDetail): void {
    this.socket.send({ type: "error", code, message, ...(ref ? { ref } : {}), ...(quota ? { quota } : {}) });
  }

  /** Raw client message. */
  async onMessage(raw: string, received = performance.now()): Promise<void> {
    if (this.closed) return;
    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      this.socket.send(parsed.error); // connection remains open
      return;
    }
    try {
      if (parsed.message.type === "user.message") latency.record("send.queue", received);
      await this.handle(parsed.message, received);
      if (parsed.message.type === "threads.list") latency.record("space.list", received);
    } catch (e) {
      if (e instanceof CortexRefusedError && e.code === "quota_exceeded") {
        this.error("quota_exceeded", e.message, parsed.message.type, e.quota);
        return;
      }
      this.error("internal", e instanceof Error ? e.message : "internal error", parsed.message.type);
    }
  }

  private async handle(m: ClientMessage, received: number): Promise<void> {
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
          const stream = spaceThreadWorkflowId(this.tenant, m.spaceId, m.threadId);
          if (this.subscriptions.has(stream)) {
            if (this.sentAt.size >= 128) this.sentAt.delete(this.sentAt.keys().next().value!);
            this.sentAt.set(JSON.stringify([stream, m.clientMessageId]), received);
          }
          const ok = await this.deps.runtime.sendSpaceMessage(this.tenant, m.spaceId, m.threadId, {
            clientMessageId: m.clientMessageId,
            userId: this.userId,
            userName: member.userName ?? this.userId,
            text: m.text,
            ...(m.attachments?.length ? { attachments: m.attachments } : {}),
            ...(m.mentions?.length ? { mentions: m.mentions } : {}),
          });
          if (ok) latency.record("space.signal", received);
          else {
            this.sentAt.delete(JSON.stringify([stream, m.clientMessageId]));
            this.error("not_found", "space thread not found", m.type);
          }
          return;
        }
        // Recipient is strictly the harness from the verified token; values from the message body are ignored.
        const ok = await this.deps.runtime.sendUserMessage(this.tenant, this.userId, {
          clientMessageId: m.clientMessageId,
          text: m.text,
          ...(m.attachments?.length ? { attachments: m.attachments } : {}),
          ...(this.deviceId ? { deviceId: this.deviceId } : {}),
        });
        if (ok) latency.record("personal.signal", received);
        else this.error("unavailable", "personal agent is not provisioned yet", m.type);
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
        if (r === "forbidden" || r === "not_found")
          this.error(r === "forbidden" ? "forbidden" : "not_found", `task ${m.taskId} is not yours or does not exist`, m.type);
        return;
      }
      case "stream.resume":
        return this.onResume(m.cursor, m.approvalInbox === true);
      case "space.subscribe":
        return this.onSpaceSubscribe(m, received);
      case "space.unsubscribe":
        return this.onSpaceUnsubscribe(m);
      case "threads.list":
      case "threads.create":
      case "threads.read":
      case "threads.delete":
        return this.onThreads(m);
      case "spaces.unread.sync":
        return this.onSpacesUnreadSync(m);
      case "thread.mark_read":
        return this.onThreadMarkRead(m);
      case "thread.readers":
        return this.onThreadReaders(m);
      case "thread.notify_mode":
        return this.onThreadNotifyMode(m);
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
      case "conversations.action": {
        const { target, requestId, action } = m;
        let userName = this.userId;
        if ("spaceId" in target) {
          const member = await this.requireSpaceMember(target.spaceId, requestId, action.op !== "history");
          if (!member) return;
          userName = member.userName ?? userName;
        }
        const result = await this.deps.runtime
          .interact?.(this.tenant, { ...m, userId: this.userId, userName, ...(this.deviceId ? { deviceId: this.deviceId } : {}) })
          .catch(() => undefined);
        this.socket.send({ type: "conversations.result", requestId, ...(result ?? { error: "unavailable" as const }) });
        return;
      }
      case "conversations.list":
      case "conversations.read":
      case "conversations.switch":
        return this.onConversations(m);
      case "search.query":
        return this.onSearchQuery(m);
      case "search.context":
        return this.onSearchContext(m);
      case "context.blocks":
        return this.onContextBlocks(m);
      case "context.table":
        return this.onContextTable(m);
      case "contexts.list":
      case "contexts.active":
      case "contexts.get":
      case "contexts.create":
      case "contexts.update":
      case "contexts.members.add":
      case "contexts.members.remove":
      case "contexts.share":
      case "contexts.share.revoke":
        return this.onContexts(m);
    }
  }

  private async requireSpaceMember(spaceId: string, ref: string, write = false) {
    const access = this.deps.spaceAccess;
    if (!access) {
      this.error("unavailable", "shared spaces are not configured", ref);
      return undefined;
    }
    const started = performance.now();
    const member = await access.getMember(this.tenant, spaceId, this.userId);
    latency.record("space.access", started);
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

  private async onSpaceSubscribe(m: Extract<ClientMessage, { type: "space.subscribe" }>, received: number): Promise<void> {
    const member = await this.requireSpaceMember(m.spaceId, m.type);
    if (!member) return;
    const streamKey = spaceThreadWorkflowId(this.tenant, m.spaceId, m.threadId);
    this.subscriptions.get(streamKey)?.();
    this.subscriptions.delete(streamKey);

    // On a cold open Redis can still contain pre-upgrade events. Temporal replay
    // recovers explicit recipients from the original signals. Leave live traffic
    // and reconnects alone, and keep serving Redis if the workflow is unavailable.
    const recipients = new Map<string, string[]>();
    if (!m.cursor && !m.pageSize) {
      const snapshot = await this.deps.runtime.spaceThreadSnapshot(this.tenant, m.spaceId, m.threadId).catch(() => undefined);
      for (const row of snapshot?.messages.slice(-1000) ?? []) {
        if (row.role === "user" && row.addressedAgentIds?.length) recipients.set(row.id, row.addressedAgentIds);
      }
    }
    const send = (e: StreamEvent): void => {
      // Older retained Redis entries contain raw approvals; never replay them to subscribers.
      if (e.type === "approval.request" || e.type === "approval.resolved") return;
      if (e.type === "tool.started" && e.summary) {
        const {summary: _summary, ...safe} = e;
        this.socket.send(safe);
        return;
      }
      if (this.sentAt.size && e.type === "thread.message" && e.author.id === this.userId) {
        const key = JSON.stringify([streamKey, e.messageId]);
        const started = this.sentAt.get(key);
        if (started !== undefined) {
          this.sentAt.delete(key);
          latency.record("space.echo", started);
        }
      }
      const ids = e.type === "thread.message" && !e.addressedAgentIds ? recipients.get(e.messageId) : undefined;
      this.socket.send(ids && e.type === "thread.message" ? { ...e, addressedAgentIds: ids } : e);
    };
    let sub = m.pageSize && !m.cursor ? { stale: true as const } : await this.deps.hub.subscribe(streamKey, m.cursor, send);
    recipients.clear();
    if (sub.stale && m.pageSize) {
      const cursor = (await this.deps.hub.lastCursor(streamKey)) ?? "0-0";
      // Subscribe before querying the workflow. Recording this boundary is the last
      // ordered operation. A message can now be sent while the page is being read.
      let pending: StreamEvent[] | undefined = [];
      let bufferedBytes = 0;
      const live = this.deps.hub.attach(streamKey, cursor, (event) => {
        if (!pending) return send(event);
        bufferedBytes += Buffer.byteLength(JSON.stringify(event));
        if (pending.length >= 2000 || bufferedBytes > 4 * 1024 * 1024) {
          this.terminate(1013, "unavailable", "history catch-up overflow");
          return;
        }
        pending.push(event);
      });
      sub = live;
      const current = () => !this.closed && this.subscriptions.get(streamKey) === live.unsubscribe;
      void this.sendThreadSnapshot(m, streamKey, cursor, current, received).then(() => {
        if (!current()) return;
        const queue = pending;
        pending = undefined;
        for (const event of queue ?? []) send(event);
      }).catch(() => {
        if (!current()) return;
        // A failed cold read must never advance a client's cursor past missing data.
        this.terminate(1013, "unavailable", "history unavailable");
      });
    } else if (sub.stale) {
      const last = await this.deps.hub.lastCursor(streamKey);
      await this.sendThreadSnapshot(m, streamKey, last ?? "0-0", () => !this.closed, received);
      sub = await this.deps.hub.subscribe(streamKey, last, send);
      if (sub.stale) return;
    }
    if (this.closed) { sub.unsubscribe(); return; }
    this.subscriptions.set(streamKey, sub.unsubscribe);
    this.ensureSpaceActivity(m.spaceId);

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
        ...(member.userName ? { userName: member.userName } : {}),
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

  private async sendThreadSnapshot(
    m: Extract<ClientMessage, { type: "space.subscribe" }>, streamKey: string, cursor: string, current: () => boolean, received: number,
  ): Promise<void> {
    const window = m.pageSize ? { limit: m.pageSize } : undefined;
    const pageStarted = performance.now();
    const [snap, meta] = await Promise.all([
      this.spaceThreadSnapshotWhenReady(m.spaceId, m.threadId, window, cursor),
      this.deps.threadState?.getThreadReadMeta({
        tenant: this.tenant, spaceId: m.spaceId, threadId: m.threadId, userId: this.userId,
      }).catch(() => undefined),
    ]);
    if (!current()) return;
    latency.record("space.page", pageStarted);
    if (snap && !snap.ready && m.pageSize) throw new Error("thread not ready");
    if (m.pageSize && (!snap || snap.archived)) {
      await this.onSpaceUnsubscribe({ type: "space.unsubscribe", spaceId: m.spaceId, threadId: m.threadId });
      this.error("not_found", "thread not found", m.type);
      return;
    }
    const messages = normalizeThreadMessages(snap?.messages ?? []);
    if (!m.pageSize && snap && messages.length) {
      await this.deps.threadState?.upsertThread({
        tenant: this.tenant, spaceId: m.spaceId, threadId: m.threadId, title: snap.title,
        updatedAt: snap.updatedAt, latestSeq: messages.at(-1)?.seq ?? snap.messageCount,
      }).catch(() => undefined);
    }
    const runs = (snap?.activeRuns ?? []).slice(-500);
    const cardsStarted = performance.now();
    const artifacts = m.pageSize ? await this.threadArtifacts(streamKey, messages, runs.map((r) => r.runId)) : [];
    if (m.pageSize) latency.record("space.artifacts", cardsStarted);
    // Access may have changed while the cursor was being captured, before
    // revokeSpace could see the subscription in spaceRefs.
    if (m.pageSize && current() && !(await this.requireSpaceMember(m.spaceId, m.type))) {
      if (current()) await this.onSpaceUnsubscribe({ type: "space.unsubscribe", spaceId: m.spaceId, threadId: m.threadId });
      return;
    }
    if (!current()) return;
    // Compare the authorized materialized page, including edits, reactions and citations.
    // Counts and stream cursors alone are insufficient validators. Always refresh live metadata.
    const historyTag = m.pageSize && m.historyTag && messages.length
      ? createHash("sha256").update(JSON.stringify(messages)).digest("hex") : undefined;
    const reuse = !!historyTag && historyTag === m.historyTag;
    latency.record("space.history", received);
    this.socket.send({
      type: "stream.snapshot", cursor, spaceId: m.spaceId, threadId: m.threadId,
      messages: reuse ? [] : messages,
      ...(historyTag ? { historyTag } : {}),
      ...(reuse ? { historyUnchanged: true as const } : {}),
      ...(m.pageSize ? { hasOlder: !!snap?.hasOlder, artifacts } : {}),
      pendingApprovals: [],
      tasks: runs.map((run) => ({
        taskId: run.runId, kind: "agent_run", status: "running", initiatedBy: run.userId,
        title: run.taskTitle ?? run.agentTitle,
        author: { kind: "agent", id: run.agentId, name: run.agentTitle, agentVersion: run.agentVersion },
      })),
      ...(meta ? { lastReadSeq: meta.lastReadSeq, otherReadWatermark: meta.otherReadWatermark } : {}),
    });
  }

  private threadArtifacts(streamKey: string, messages: ShownMessage[], active: string[] = []) {
    return this.deps.hub.artifacts(streamKey, [...active, ...messages.flatMap((m) => m.runId ? [m.runId] : [])]).catch(() => []);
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
    const isWrite = m.type === "threads.create" || m.type === "threads.delete";
    const member = await this.requireSpaceMember(m.spaceId, m.requestId, isWrite);
    if (!member) return;
    if (m.type === "threads.list") {
      if (this.deps.threadState) {
        let threads = await this.deps.threadState.listThreads({
          tenant: this.tenant,
          spaceId: m.spaceId,
          userId: this.userId,
        });
        if (threads.length === 0) {
          const fallback = await this.deps.runtime.listSpaceThreads(this.tenant, m.spaceId);
          if (fallback.length > 0) {
            await Promise.all(
              fallback.map((th) =>
                this.deps.threadState!.upsertThread({
                  tenant: this.tenant,
                  spaceId: m.spaceId,
                  threadId: th.id,
                  title: th.title,
                  updatedAt: th.updatedAt,
                  latestSeq: th.messageCount,
                }),
              ),
            ).catch(() => undefined);
            threads = await this.deps.threadState.listThreads({
              tenant: this.tenant,
              spaceId: m.spaceId,
              userId: this.userId,
            });
          }
        }
        this.socket.send({ type: "threads.listing", requestId: m.requestId, spaceId: m.spaceId, threads: threads.slice(0, 500) });
        return;
      }
      const threads = await this.deps.runtime.listSpaceThreads(this.tenant, m.spaceId);
      this.socket.send({ type: "threads.listing", requestId: m.requestId, spaceId: m.spaceId, threads: threads.slice(0, 500) });
      return;
    }
    if (m.type === "threads.create") {
      const thread = await this.deps.runtime.createSpaceThread(this.tenant, m.spaceId, this.userId, m.title);
      await this.deps.threadState
        ?.upsertThread({
          tenant: this.tenant,
          spaceId: m.spaceId,
          threadId: thread.id,
          title: thread.title,
          updatedAt: thread.updatedAt,
          latestSeq: thread.messageCount,
        })
        .catch(() => undefined);
      await this.deps.workspaceSearch
        ?.upsert({
          tenant: this.tenant,
          scope: `shared:${m.spaceId}`,
          entityType: "thread",
          entityId: thread.id,
          spaceId: m.spaceId,
          threadId: thread.id,
          title: thread.title,
          body: "",
          updatedAt: thread.updatedAt,
        })
        .catch(() => undefined);
      this.ensureSpaceActivity(m.spaceId);
      this.socket.send({ type: "thread.created", requestId: m.requestId, thread });
      return;
    }
    if (m.type === "threads.delete") {
      const deleted = await this.deps.runtime.deleteSpaceThread(this.tenant, m.spaceId, m.threadId, this.userId);
      if (!deleted) {
        this.error("not_found", "thread not found", m.requestId);
        return;
      }
      await this.deps.threadState
        ?.archiveThread({ tenant: this.tenant, spaceId: m.spaceId, threadId: m.threadId })
        .catch(() => undefined);
      await this.deps.workspaceSearch
        ?.deleteThread(this.tenant, m.spaceId, m.threadId)
        .catch(() => undefined);
      await this.deps.spaceActivity
        ?.publish(this.tenant, m.spaceId, {
          type: "thread.deleted_activity",
          spaceId: m.spaceId,
          threadId: m.threadId,
        })
        .catch(() => undefined);
      const streamKey = spaceThreadWorkflowId(this.tenant, m.spaceId, m.threadId);
      this.subscriptions.get(streamKey)?.();
      this.subscriptions.delete(streamKey);
      this.spaceRefs.get(m.spaceId)?.delete(streamKey);
      this.socket.send({ type: "thread.deleted", requestId: m.requestId, spaceId: m.spaceId, threadId: m.threadId });
      return;
    }
    const window = m.beforeSeq ? { limit: 50, beforeSeq: m.beforeSeq } : undefined;
    const snap = await this.spaceThreadSnapshotWhenReady(m.spaceId, m.threadId, window);
    if (!snap || snap.archived || !snap.ready) {
      this.error("not_found", "thread not found", m.requestId);
      return;
    }
    const messages = normalizeThreadMessages(snap.messages);
    const artifacts = window ? await this.threadArtifacts(spaceThreadWorkflowId(this.tenant, m.spaceId, m.threadId), messages) : [];
    if (window && !(await this.requireSpaceMember(m.spaceId, m.requestId))) return;
    this.socket.send({
      type: "thread.transcript",
      requestId: m.requestId,
      spaceId: m.spaceId,
      threadId: m.threadId,
      messages,
      ...(window ? { hasOlder: !!snap.hasOlder, artifacts } : {}),
    });
  }

  private ensureSpaceActivity(spaceId: string): void {
    if (this.closed || !this.deps.spaceActivity || this.activitySubs.has(spaceId)) return;
    const unsub = this.deps.spaceActivity.subscribe(this.tenant, spaceId, (ev) => {
      if (this.closed) return;
      if (ev.type === "thread.activity" || ev.type === "thread.read_watermark" || ev.type === "context.indexing") {
        this.socket.send(ev);
        return;
      }
      if (ev.type === "thread.deleted_activity") {
        void this.pushUnreadSnapshot().catch(() => undefined);
      }
    });
    this.activitySubs.set(spaceId, unsub);
  }

  private async ensureAllSpaceActivities(): Promise<string[]> {
    const spaceIds = this.deps.listUserSpaces
      ? await this.deps.listUserSpaces(this.tenant, this.userId).catch(() => [...this.activitySubs.keys()])
      : [...new Set([...this.activitySubs.keys(), ...this.spaceRefs.keys()])];
    const allowed = new Set(spaceIds);
    for (const [sid, unsub] of this.activitySubs) {
      if (!allowed.has(sid)) {
        unsub();
        this.activitySubs.delete(sid);
      }
    }
    for (const sid of spaceIds) this.ensureSpaceActivity(sid);
    return spaceIds;
  }

  private async pushUnreadSnapshot(requestId?: string): Promise<void> {
    const spaceIds = await this.ensureAllSpaceActivities();
    const spaces = this.deps.threadState
      ? await this.deps.threadState.getSpaceUnreadSummaries({
          tenant: this.tenant,
          userId: this.userId,
          spaceIds,
        })
      : spaceIds.map((spaceId) => ({ spaceId, unreadCount: 0, unreadMentions: 0 }));
    this.socket.send({
      type: "spaces.unread.snapshot",
      ...(requestId ? { requestId } : {}),
      spaces: spaces.slice(0, 500),
    });
  }

  private async onSpacesUnreadSync(m: Extract<ClientMessage, { type: "spaces.unread.sync" }>): Promise<void> {
    await this.pushUnreadSnapshot(m.requestId);
  }

  private async onThreadMarkRead(m: Extract<ClientMessage, { type: "thread.mark_read" }>): Promise<void> {
    const ref = m.requestId ?? m.type;
    const member = await this.requireSpaceMember(m.spaceId, ref);
    if (!member) return;
    if (!this.deps.threadState) return;
    const res = await this.deps.threadState.markRead({
      tenant: this.tenant,
      spaceId: m.spaceId,
      threadId: m.threadId,
      userId: this.userId,
      seq: m.seq,
    });
    if (res.userCursorAdvanced || res.watermarkChanged) {
      await this.deps.spaceActivity?.publish(this.tenant, m.spaceId, {
        type: "thread.read_watermark",
        spaceId: m.spaceId,
        threadId: m.threadId,
        readerUserId: this.userId,
        readerLastReadSeq: res.userLastReadSeq,
        maxReadSeq: res.maxReadSeq,
        maxReadByUser: res.maxReadByUser,
        secondReadSeq: res.secondReadSeq,
      });
    }
  }

  private async onThreadReaders(m: Extract<ClientMessage, { type: "thread.readers" }>): Promise<void> {
    const member = await this.requireSpaceMember(m.spaceId, m.requestId);
    if (!member) return;
    const readers = this.deps.threadState
      ? await this.deps.threadState.listReaders({
          tenant: this.tenant,
          spaceId: m.spaceId,
          threadId: m.threadId,
          seq: m.seq,
        })
      : [];
    this.socket.send({
      type: "thread.readers.result",
      requestId: m.requestId,
      spaceId: m.spaceId,
      threadId: m.threadId,
      seq: m.seq,
      readers: readers.slice(0, 200),
    });
  }

  private async onThreadNotifyMode(m: Extract<ClientMessage, { type: "thread.notify_mode" }>): Promise<void> {
    const member = await this.requireSpaceMember(m.spaceId, m.requestId);
    if (!member) return;
    if (this.deps.threadState) {
      await this.deps.threadState.setNotifyMode({
        tenant: this.tenant,
        spaceId: m.spaceId,
        threadId: m.threadId,
        userId: this.userId,
        mode: m.mode,
      });
    }
    this.socket.send({
      type: "thread.notify_mode.updated",
      requestId: m.requestId,
      spaceId: m.spaceId,
      threadId: m.threadId,
      mode: m.mode,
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

  /** Owner harness conversations (spec "Listing and switching conversations"): responds with the same `requestId`. */
  private async onConversations(m: Extract<ClientMessage, { type: "conversations.list"|"conversations.switch"|"conversations.read" }>): Promise<void> {
    try {
      if (m.type === "conversations.list") {
        const snap = await this.snapshotWhenReady();
        if (!snap) {
          this.error("unavailable", "personal agent is not provisioned yet", m.requestId);
          return;
        }
        const currentId = snap.conversationId ?? "current";
        this.selectedConversation ??= currentId;
        const conversations = snap.conversations ?? [{ id: currentId, title: "", updatedAt: new Date().toISOString(), messageCount: toShownMessages(snap.messages).length }];
        this.socket.send({ type: "conversations.listing", requestId: m.requestId, currentId, conversations: conversations.slice(0, 500) });
        return;
      }
      if (m.type === "conversations.read") {
        const r = await this.deps.runtime.conversation(this.tenant, this.userId, { kind: "read", conversationId: m.conversationId });
        this.socket.send({
          type: "conversations.transcript",
          requestId: m.requestId,
          conversationId: r.conversationId,
          messages: r.messages.map((m) => ({ ...m, originConversationId: r.conversationId })),
        });
        return;
      }
      const r = await this.deps.runtime.conversation(this.tenant, this.userId, { kind: "switch", ...(m.conversationId ? { conversationId: m.conversationId } : {}) });
      this.selectedConversation = r.conversationId;
      this.socket.send({
        type: "conversations.switched",
        requestId: m.requestId,
        conversationId: r.conversationId,
        messages: r.messages.map((m) => ({ ...m, originConversationId: r.conversationId })),
      });
    } catch (e) {
      if (e instanceof ConversationError) this.error(e.code, e.message, m.requestId);
      else this.error("internal", e instanceof Error ? e.message : "internal error", m.requestId);
    }
  }

  /**
   * Global workspace search (`workspace-search` spec, concept §11.10).
   * Allowed scopes are always computed server-side from active Cortex Spaces (`status === "active"`).
   */
  private async onSearchQuery(m: Extract<ClientMessage, { type: "search.query" }>): Promise<void> {
    const searchStore = this.deps.workspaceSearch;
    if (!searchStore) {
      this.error("unavailable", "workspace search is not configured", m.requestId);
      return;
    }
    const limit = m.limit ?? 20;
    const offset = m.offset ?? 0;

    const activeSpaces: UserSpaceSummary[] = this.deps.spaceAccess?.listActiveSpaces
      ? await this.deps.spaceAccess.listActiveSpaces(this.tenant, this.userId)
      : [];
    const activeById = new Map(activeSpaces.map((s) => [s.id, s]));
    const personalScope = `personal:${this.userId}`;

    let allowedScopes: string[];
    let spacesToMatch: UserSpaceSummary[];
    if (m.spaceId === "personal") {
      allowedScopes = [personalScope];
      spacesToMatch = [];
    } else if (m.spaceId !== undefined) {
      const target = activeById.get(m.spaceId);
      if (!target) {
        // Foreign, archived, or non-existent spaceId: return empty results without leaking existence.
        this.socket.send({
          type: "search.results",
          requestId: m.requestId,
          query: m.query,
          totalByCategory: emptyCategoryTotals(),
          hits: [],
          hasMore: false,
        });
        return;
      }
      allowedScopes = [`shared:${target.id}`];
      spacesToMatch = [target];
    } else {
      allowedScopes = [personalScope, ...activeSpaces.map((s) => `shared:${s.id}`)];
      spacesToMatch = activeSpaces;
    }

    const nowIso = new Date((this.deps.now ?? Date.now)()).toISOString();
    const matchedSpaces = matchSpacesInMemory(spacesToMatch, m.query, nowIso);
    const requestedTypes = m.types;
    const includeSpaces = !requestedTypes || requestedTypes.includes("space");
    const dbTypes: IndexedEntityType[] | undefined = requestedTypes
      ? requestedTypes.filter((t): t is IndexedEntityType => t !== "space")
      : undefined;

    if (requestedTypes && dbTypes && dbTypes.length === 0) {
      const pageHits = matchedSpaces.slice(offset, offset + limit);
      this.socket.send({
        type: "search.results",
        requestId: m.requestId,
        query: m.query,
        totalByCategory: { spaces: matchedSpaces.length, chats: 0, threads: 0, files: 0 },
        hits: pageHits,
        hasMore: offset + pageHits.length < matchedSpaces.length,
      });
      return;
    }

    const enrichHit = (hit: SearchHit): SearchHit => {
      if (!hit.spaceId) return hit;
      const sp = activeById.get(hit.spaceId);
      if (!sp) return hit;
      return {
        ...hit,
        ...(hit.spaceTitle ? {} : { spaceTitle: sp.title.slice(0, 200) }),
        ...(hit.spaceRole ? {} : { spaceRole: sp.role }),
      };
    };

    if (includeSpaces && matchedSpaces.length > 0) {
      const windowLimit = Math.min(200, offset + limit);
      const dbRes = await searchStore.search({
        tenant: this.tenant,
        allowedScopes,
        query: m.query,
        ...(dbTypes ? { types: dbTypes } : {}),
        limit: windowLimit,
        offset: 0,
      });
      const merged = [...matchedSpaces, ...dbRes.hits.map(enrichHit)].sort(
        (a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt),
      );
      const pageHits = merged.slice(offset, offset + limit);
      const totalFiltered = matchedSpaces.length + dbRes.filteredTotal;
      this.socket.send({
        type: "search.results",
        requestId: m.requestId,
        query: m.query,
        totalByCategory: {
          spaces: matchedSpaces.length,
          chats: dbRes.totalByCategory.chats,
          threads: dbRes.totalByCategory.threads,
          files: dbRes.totalByCategory.files,
        },
        hits: pageHits,
        hasMore: offset + pageHits.length < totalFiltered,
      });
      return;
    }

    const dbRes = await searchStore.search({
      tenant: this.tenant,
      allowedScopes,
      query: m.query,
      ...(dbTypes ? { types: dbTypes } : {}),
      limit,
      offset,
    });
    this.socket.send({
      type: "search.results",
      requestId: m.requestId,
      query: m.query,
      totalByCategory: {
        spaces: matchedSpaces.length,
        chats: dbRes.totalByCategory.chats,
        threads: dbRes.totalByCategory.threads,
        files: dbRes.totalByCategory.files,
      },
      hits: dbRes.hits.map(enrichHit),
      hasMore: dbRes.hasMore,
    });
  }

  /** Loads a window of messages around `messageId` (or `seq`) for jumping into personal chat or Space thread context. */
  private async onSearchContext(m: Extract<ClientMessage, { type: "search.context" }>): Promise<void> {
    const radius = m.radius ?? 25;
    if (m.scope === "personal") {
      const conversationId = m.conversationId as string;
      let res;
      try {
        res = await this.deps.runtime.conversation(this.tenant, this.userId, { kind: "read", conversationId });
      } catch (e) {
        if (e instanceof ConversationError) this.error(e.code, e.message, m.requestId);
        else this.error("internal", e instanceof Error ? e.message : "internal error", m.requestId);
        return;
      }
      const all: ShownMessage[] = res.messages.map((msg, idx) => (msg.seq !== undefined ? msg : { ...msg, seq: idx + 1 }));
      let focusIdx = all.findIndex((msg) => msg.id === m.messageId);
      if (focusIdx < 0 && m.seq !== undefined) {
        focusIdx = all.findIndex((msg) => msg.seq === m.seq);
      }
      if (focusIdx < 0) {
        this.error("not_found", "message not found in conversation", m.requestId);
        return;
      }
      const start = Math.max(0, focusIdx - radius);
      const end = Math.min(all.length, focusIdx + radius + 1);
      this.socket.send({
        type: "search.context.result",
        requestId: m.requestId,
        scope: "personal",
        conversationId: res.conversationId,
        focusMessageId: all[focusIdx]!.id,
        messages: all.slice(start, end),
        hasOlder: start > 0,
        hasNewer: end < all.length,
      });
      return;
    }

    const spaceId = m.spaceId as string;
    const threadId = m.threadId as string;
    const member = await this.requireSpaceMember(spaceId, m.requestId);
    if (!member) return;
    const snap = await this.spaceThreadSnapshotWhenReady(spaceId, threadId, { focus: m.messageId, seq: m.seq, radius });
    if (!snap || snap.archived) {
      this.error("not_found", "thread not found", m.requestId);
      return;
    }
    const focus = snap.messages.find((row) => row.id === m.messageId) ?? snap.messages.find((row) => row.seq === m.seq);
    if (!focus) {
      this.error("not_found", "message not found in thread", m.requestId);
      return;
    }
    this.socket.send({
      type: "search.context.result", requestId: m.requestId, scope: "space", spaceId, threadId,
      focusMessageId: focus.id, messages: [...snap.messages], hasOlder: !!snap.hasOlder, hasNewer: !!snap.hasNewer,
    });
  }

  /** Files in the owner's space or a shared Space: responds with the same `requestId`, or `error` with `ref = requestId` on failure. */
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
            ...(m.originThreadId ? { originThreadId: m.originThreadId } : {}),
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
            ...(m.encoding ? { encoding: m.encoding } : {}),
            ...(m.mediaType ? { mediaType: m.mediaType } : {}),
            ...(m.spaceId ? { spaceId: m.spaceId } : {}),
            ...(m.expectedSha256 ? { expectedSha256: m.expectedSha256 } : {}),
            ...(m.originThreadId ? { originThreadId: m.originThreadId } : {}),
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

  private async onContextBlocks(m: Extract<ClientMessage, { type: "context.blocks" }>): Promise<void> {
    const files = this.deps.files;
    if (!files?.readBlocks) {
      this.error("unavailable", "context blocks preview is not configured", m.requestId);
      return;
    }
    if (m.spaceId) {
      const member = await this.requireSpaceMember(m.spaceId, m.requestId, false);
      if (!member) return;
    }
    try {
      const res = await files.readBlocks(this.tenant, this.userId, {
        path: m.path,
        ...(m.spaceId ? { spaceId: m.spaceId } : {}),
        ...(m.sourceScope ? { sourceScope: m.sourceScope } : {}),
        ...(m.versionId ? { versionId: m.versionId } : {}),
        ...(m.threadId ? { threadId: m.threadId } : {}),
        ...(m.conversationId ? { conversationId: m.conversationId } : {}),
      });
      this.socket.send({
        type: "context.blocks.result",
        requestId: m.requestId,
        path: res.path,
        mediaType: res.mediaType,
        ...(res.totalPages !== undefined ? { totalPages: res.totalPages } : {}),
        blocks: res.blocks,
        ...(res.verified !== undefined ? { verified: res.verified } : {}),
        ...(res.sensitivity !== undefined ? { sensitivity: res.sensitivity } : {}),
        ...(res.expiresAt !== undefined ? { expiresAt: res.expiresAt } : {}),
      });
    } catch (e) {
      if (e instanceof FilesError) this.error(e.code, e.message, m.requestId);
      else this.error("internal", e instanceof Error ? e.message : "internal error", m.requestId);
    }
  }

  private async onContextTable(m: Extract<ClientMessage, { type: "context.table" }>): Promise<void> {
    const files = this.deps.files;
    if (!files?.readTable) {
      this.error("unavailable", "table preview is not configured", m.requestId);
      return;
    }
    if (m.spaceId) {
      const member = await this.requireSpaceMember(m.spaceId, m.requestId, false);
      if (!member) return;
    }
    try {
      const res = await files.readTable(this.tenant, this.userId, {
        path: m.path,
        ...(m.spaceId ? { spaceId: m.spaceId } : {}),
        ...(m.sourceScope ? { sourceScope: m.sourceScope } : {}),
        ...(m.versionId ? { versionId: m.versionId } : {}),
        ...(m.threadId ? { threadId: m.threadId } : {}),
        ...(m.conversationId ? { conversationId: m.conversationId } : {}),
      });
      this.socket.send({
        type: "context.table.result",
        requestId: m.requestId,
        path: res.path,
        format: res.format,
        sheets: res.sheets,
        ...(res.verified !== undefined ? { verified: res.verified } : {}),
        ...(res.sensitivity !== undefined ? { sensitivity: res.sensitivity } : {}),
        ...(res.expiresAt !== undefined ? { expiresAt: res.expiresAt } : {}),
      });
    } catch (e) {
      if (e instanceof FilesError) this.error(e.code, e.message, m.requestId);
      else this.error("internal", e instanceof Error ? e.message : "internal error", m.requestId);
    }
  }

  /** Named Contexts & Live/Snapshot Sharing (`space-context-stage-3`). */
  private async onContexts(m: Extract<ClientMessage, { type: `contexts.${string}` }>): Promise<void> {
    const files = this.deps.files;
    if (!files) {
      this.error("unavailable", "space service is not configured", m.requestId);
      return;
    }
    const isWrite =
      m.type === "contexts.create" ||
      m.type === "contexts.update" ||
      m.type === "contexts.members.add" ||
      m.type === "contexts.members.remove" ||
      m.type === "contexts.share" ||
      m.type === "contexts.share.revoke";
    if (m.spaceId) {
      const member = await this.requireSpaceMember(m.spaceId, m.requestId, isWrite);
      if (!member) return;
    }

    // Security check: prevent sharing a context into a foreign Space/thread where the caller is not a member,
    // and restrict sharing into a department to curator/admin/unit-head roles (Stage 5 governance).
    if (m.type === "contexts.share") {
      if (m.targetType === "space") {
        const targetMember = await this.requireSpaceMember(m.targetId, m.requestId, false);
        if (!targetMember) return;
      } else if (m.targetType === "thread") {
        const targetSpaceId = m.targetId.split("/")[0]?.trim();
        if (!targetSpaceId) {
          this.error("invalid_message", "thread targetId must have format spaceId/threadId", m.requestId);
          return;
        }
        const targetMember = await this.requireSpaceMember(targetSpaceId, m.requestId, false);
        if (!targetMember) return;
      } else if (m.targetType === "department") {
        const privilegedRoles = new Set(["superuser", "client-admin", "context-curator", "unit-head"]);
        const hasPrivilege = (this.claims.roles ?? []).some((r) => privilegedRoles.has(r));
        if (!hasPrivilege) {
          this.error("forbidden", "sharing context to a department requires curator or administrator role", m.requestId);
          return;
        }
      }
    }

    try {
      switch (m.type) {
        case "contexts.list": {
          if (!files.listContexts) {
            this.error("unavailable", "named contexts are not configured", m.requestId);
            return;
          }
          const contexts = await files.listContexts(this.tenant, this.userId, {
            ...(m.spaceId ? { spaceId: m.spaceId } : {}),
            ...(m.includeShared !== undefined ? { includeShared: m.includeShared } : {}),
          });
          this.socket.send({ type: "contexts.listing", requestId: m.requestId, contexts });
          return;
        }
        case "contexts.active": {
          if (!files.activeContexts) {
            this.error("unavailable", "named contexts are not configured", m.requestId);
            return;
          }
          const res = await files.activeContexts(this.tenant, this.userId, {
            ...(m.spaceId ? { spaceId: m.spaceId } : {}),
            ...(m.threadId ? { threadId: m.threadId } : {}),
            ...(m.conversationId ? { conversationId: m.conversationId } : {}),
          });
          this.socket.send({
            type: "contexts.active.result",
            requestId: m.requestId,
            items: res.items,
            hasDepartmentContext: res.hasDepartmentContext,
            hasCompanyContext: res.hasCompanyContext,
          });
          return;
        }
        case "contexts.get": {
          if (!files.getContext) {
            this.error("unavailable", "named contexts are not configured", m.requestId);
            return;
          }
          const context = await files.getContext(this.tenant, this.userId, {
            contextId: m.contextId,
            ...(m.spaceId ? { spaceId: m.spaceId } : {}),
            ...(m.threadId ? { threadId: m.threadId } : {}),
            ...(m.conversationId ? { conversationId: m.conversationId } : {}),
          });
          this.socket.send({ type: "contexts.detail", requestId: m.requestId, context });
          return;
        }
        case "contexts.create": {
          if (!files.createContext) {
            this.error("unavailable", "named contexts are not configured", m.requestId);
            return;
          }
          const context = await files.createContext(this.tenant, this.userId, {
            ...(m.spaceId ? { spaceId: m.spaceId } : {}),
            name: m.name,
            ...(m.description !== undefined ? { description: m.description } : {}),
            ...(m.threadId ? { threadId: m.threadId } : {}),
            ...(m.members ? { members: m.members } : {}),
          });
          this.socket.send({ type: "contexts.created", requestId: m.requestId, context });
          return;
        }
        case "contexts.update": {
          if (!files.updateContext) {
            this.error("unavailable", "named contexts are not configured", m.requestId);
            return;
          }
          const context = await files.updateContext(this.tenant, this.userId, {
            contextId: m.contextId,
            ...(m.spaceId ? { spaceId: m.spaceId } : {}),
            ...(m.name !== undefined ? { name: m.name } : {}),
            ...(m.description !== undefined ? { description: m.description } : {}),
            ...(m.archive !== undefined ? { archive: m.archive } : {}),
          });
          this.socket.send({ type: "contexts.updated", requestId: m.requestId, context });
          return;
        }
        case "contexts.members.add": {
          if (!files.addContextMembers) {
            this.error("unavailable", "named contexts are not configured", m.requestId);
            return;
          }
          const members = await files.addContextMembers(this.tenant, this.userId, {
            contextId: m.contextId,
            ...(m.spaceId ? { spaceId: m.spaceId } : {}),
            members: m.members,
          });
          this.socket.send({ type: "contexts.members.updated", requestId: m.requestId, contextId: m.contextId, members });
          return;
        }
        case "contexts.members.remove": {
          if (!files.removeContextMember) {
            this.error("unavailable", "named contexts are not configured", m.requestId);
            return;
          }
          const members = await files.removeContextMember(this.tenant, this.userId, {
            contextId: m.contextId,
            ...(m.spaceId ? { spaceId: m.spaceId } : {}),
            refType: m.refType,
            refScope: m.refScope,
            refId: m.refId,
          });
          this.socket.send({ type: "contexts.members.updated", requestId: m.requestId, contextId: m.contextId, members });
          return;
        }
        case "contexts.share": {
          if (!files.shareContext) {
            this.error("unavailable", "named contexts are not configured", m.requestId);
            return;
          }
          const share = await files.shareContext(this.tenant, this.userId, {
            contextId: m.contextId,
            ...(m.spaceId ? { spaceId: m.spaceId } : {}),
            mode: m.mode,
            targetType: m.targetType,
            targetId: m.targetId,
            ...(m.expiresAt ? { expiresAt: m.expiresAt } : {}),
          });
          this.socket.send({ type: "contexts.shared", requestId: m.requestId, share });
          return;
        }
        case "contexts.share.revoke": {
          if (!files.revokeContextShare) {
            this.error("unavailable", "named contexts are not configured", m.requestId);
            return;
          }
          await files.revokeContextShare(this.tenant, this.userId, {
            contextId: m.contextId,
            shareId: m.shareId,
            ...(m.spaceId ? { spaceId: m.spaceId } : {}),
          });
          this.socket.send({ type: "contexts.share.revoked", requestId: m.requestId, contextId: m.contextId, shareId: m.shareId });
          return;
        }
      }
    } catch (e) {
      if (e instanceof FilesError) this.error(e.code, e.message, m.requestId);
      else this.error("internal", e instanceof Error ? e.message : "internal error", m.requestId);
    }
  }

  private async onHello(m: Extract<ClientMessage, { type: "client.hello" }>): Promise<void> {
    void this.ensureAllSpaceActivities().catch(() => undefined);
    // Device is strictly the one the token was issued for (spec "Connection is bound to a registered device").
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
      // Recipient reconnected while the call was awaiting a response: resend pending calls.
      for (const call of await this.deps.bridge.pendingFor(m.deviceId)) this.socket.send(call);
    }
  }

  private inboxRevision = 0;
  private inboxEnabled = false;
  private readonly blockedSpaces = new Set<string>();
  private readonly legacyPending = new Map<string, {spaceId: string; threadId: string}>();
  private legacySeq = 0;

  private async refreshInbox(): Promise<void> {
    const revision = ++this.inboxRevision;
    const rows = await this.deps.hub.approvals(this.tenant, this.userId);
    const spaces = [...new Set(rows.flatMap(r => r.spaceId ? [r.spaceId] : []))];
    const allowed = new Set<string>();
    await Promise.all(spaces.map(async space => {
      const member = await this.deps.spaceAccess?.getMember(this.tenant, space, this.userId);
      if (member && member.userId === this.userId && member.spaceId === space && member.role !== "viewer") allowed.add(space);
    }));
    if (this.closed || revision !== this.inboxRevision) return;
    const items = rows.filter(row => row.initiatedBy === this.userId &&
      (!row.spaceId || (allowed.has(row.spaceId) && !this.blockedSpaces.has(row.spaceId))) &&
      (row.outcome || !row.expiresAt || Date.parse(row.expiresAt) > Date.now()));
    if (this.inboxEnabled) {
      this.socket.send({type:"approval.inbox",items});
      return;
    }
    // Older clients only understand individual cards. Synthetic cursors below the
    // first Redis entry cannot skip real messages on the next thread subscription.
    for (const row of items) {
      if (!row.spaceId || !row.threadId || row.outcome || this.legacyPending.has(row.requestId)) continue;
      this.legacyPending.set(row.requestId,{spaceId:row.spaceId,threadId:row.threadId});
      this.socket.send({...row, type:"approval.request", cursor:"0-"+(++this.legacySeq)});
    }
    for (const [requestId,context] of this.legacyPending) {
      const current = items.find(r=>r.requestId===requestId);
      if (current && !current.outcome) continue;
      this.legacyPending.delete(requestId);
      this.socket.send({type:"approval.resolved",...context,requestId,cursor:"0-"+(++this.legacySeq),outcome:current?.outcome ?? "withdrawn"});
    }
  }

  private async subscribeInbox(): Promise<void> {
    const key = inboxStream(this.tenant,this.userId);
    this.subscriptions.get(key)?.();
    const refresh = () => {void this.refreshInbox().catch(()=>this.error("unavailable","Cannot refresh approvals","approval.inbox"));};
    const cursor = await this.deps.hub.lastCursor(key);
    let sub = await this.deps.hub.subscribe(key, cursor, refresh);
    if (sub.stale) sub = await this.deps.hub.subscribe(key, undefined, refresh);
    if (!sub.stale) this.subscriptions.set(key,sub.unsubscribe);
    await this.refreshInbox();
  }

  private async onDecision(requestId: string, decisionId: string, decision: "approve" | "reject"): Promise<void> {
    const workflowId = requestId.split("|")[0];
    if (!workflowId) {
      this.error("not_found", "unknown approval request", "approval.decision");
      return;
    }
    try {
      if (workflowId !== this.harnessId) {
        // Legacy request ids do not carry trustworthy space or recipient information.
        const snap = await this.deps.runtime.snapshot(workflowId);
        const owner = snap?.approvalOwner;
        if (!owner || owner.userId !== this.userId || owner.tenant !== this.tenant ||
            !snap?.pendingApprovals.some(p=>p.requestId===requestId)) throw new ApprovalRejectedError();
        if (owner.spaceId) {
          const access = this.deps.spaceAccess;
          if (!access || this.blockedSpaces.has(owner.spaceId)) throw new ApprovalRejectedError();
          await access.invalidate(this.tenant,owner.spaceId,this.userId);
          const member = await access.getMember(this.tenant,owner.spaceId,this.userId);
          if (!member || member.role === "viewer" || member.userId !== this.userId || member.spaceId !== owner.spaceId)
            throw new ApprovalRejectedError();
        }
      }
      await this.deps.runtime.decideApproval(workflowId, { requestId, decisionId, decision, userId: this.userId });
    } catch (e) {
      if (e instanceof ApprovalRejectedError) {
        this.error("conflict", "Approval unavailable", "approval.decision");
        if (this.inboxEnabled) await this.refreshInbox();
        return;
      }
      this.error("timeout", "approval decision was not confirmed in time, retry", "approval.decision");
    }
  }

  private selectedConversation?: string;

  private async onResume(cursor: string | undefined, inbox: boolean): Promise<void> {
    this.inboxEnabled = inbox;
    this.subscriptions.get(this.harnessId)?.();
    this.subscriptions.delete(this.harnessId);
    // Reestablish the selection even for an empty replay. Do not forward a
    // detached turn into older clients which have a single personal message feed.
    const initial = await this.deps.runtime.snapshot(this.harnessId);
    this.selectedConversation = initial?.conversationId;
    const send = (e: StreamEvent): void => {
      if ("originConversationId" in e && e.originConversationId && e.originConversationId !== this.selectedConversation) return;
      if (e.type === "conversation.switched") this.selectedConversation = e.conversationId;
      if (inbox && (e.type === "approval.request" || e.type === "approval.resolved")) return;
      this.socket.send(e);
    };
    let sub = await this.deps.hub.subscribe(this.harnessId, cursor, send);
    if (sub.stale) {
      // Cursor is older than retained history: send workflow snapshot instead of silently skipping (spec "Cursor outside retained stream").
      const last = await this.deps.hub.lastCursor(this.harnessId);
      const snap = await this.snapshotWhenReady();
      this.selectedConversation = snap?.conversationId;
      this.socket.send({
        type: "stream.snapshot",
        cursor: last ?? "0-0",
        messages: toShownMessages(snap?.messages ?? []).map((m) => ({ ...m, originConversationId: snap?.conversationId })),
        pendingApprovals: inbox ? [] : (snap?.pendingApprovals ?? []).map((p) => ({
          requestId: p.requestId,
          tool: p.tool,
          args: p.args,
          runId: this.harnessId,
          scope: p.scope,
        })),
        tasks: [],
      });
      sub = await this.deps.hub.subscribe(this.harnessId, last, send);
      if (sub.stale) return;
    }
    this.subscriptions.set(this.harnessId, sub.unsubscribe);
    await this.subscribeInbox();
  }

  private async snapshotWhenReady() {
    for (let i = 0; i < 20; i += 1) {
      const s = await this.deps.runtime.snapshot(this.harnessId);
      if (!s || s.ready) return s;
      await new Promise((r) => setTimeout(r, 250));
    }
    return this.deps.runtime.snapshot(this.harnessId);
  }

  private spaceThreadSnapshotWhenReady(spaceId: string, threadId: string, window?: ThreadWindow, boundary?: string) {
    return readThreadPage(
      { tenant: this.tenant, spaceId, threadId }, window, this.deps.threadState,
      () => this.deps.hub.lastCursor(spaceThreadWorkflowId(this.tenant, spaceId, threadId)),
      () => this.loadThreadSnapshot(spaceId, threadId, window), boundary,
    );
  }

  private async loadThreadSnapshot(spaceId: string, threadId: string, window?: ThreadWindow) {
    for (let i = 0; i < 20; i += 1) {
      const s = await this.deps.runtime.spaceThreadSnapshot(this.tenant, spaceId, threadId, window);
      if (!s || s.ready) return s;
      await new Promise((r) => setTimeout(r, 250));
    }
    return this.deps.runtime.spaceThreadSnapshot(this.tenant, spaceId, threadId, window);
  }

  private async onDeviceResult(m: Extract<ClientMessage, { type: "device.result" }>): Promise<void> {
    if (!this.deviceId) return;
    // Accepted only from the recipient and only once (spec `device-tools-bridge`).
    const pending = await this.deps.bridge.take(m.callId, { tenant: this.tenant, userId: this.userId, deviceId: this.deviceId });
    if (!pending) return;
    let outcome: unknown;
    if (!m.ok) {
      outcome = { ok: false, error: { code: m.error.code, message: m.error.message } };
    } else if (Buffer.byteLength(JSON.stringify(m.result ?? null), "utf8") > (this.deps.maxDeviceResultBytes ?? 512 * 1024)) {
      // Large results do not go through the conversation: upload the full document via fs.upload (spec "Large files do not go through the conversation").
      outcome = { ok: false, error: { code: "too_large", message: "device result is too large; use fs.upload for whole documents" } };
    } else {
      outcome = { ok: true, output: m.result };
    }
    await this.deps.runtime.completeDeviceCall(pending.workflowId, pending.activityId, outcome);
  }

  /** Only send the access change. The user's authenticated Space list supplies invitation details. */
  membershipChanged(spaceId: string, role: "owner" | "editor" | "viewer"): void {
    if (this.closed) return;
    if (role !== "viewer") this.blockedSpaces.delete(spaceId);
    this.socket.send({ type: "space.member_role_changed", spaceId, role });
    void this.refreshInbox().catch(()=>undefined);
    // Subscribe to newly accessible spaces without waiting for a reconnect.
    if (this.deps.listUserSpaces) void this.pushUnreadSnapshot().catch(() => undefined);
  }

  membershipLost(spaceId: string, archived: boolean): void {
    if (this.closed) return;
    if (archived) {
      if (this.spaceRefs.has(spaceId) || this.activitySubs.has(spaceId)) this.socket.send({ type: "space.archived", spaceId });
    } else {
      this.socket.send({ type: "space.member_removed", spaceId });
    }
  }

  /** Close subscriptions for a revoked/archived Space while keeping the connection open for the personal harness. */
  async revokeSpace(spaceId: string, reason: string): Promise<number> {
    if (this.closed) return 0;
    this.blockedSpaces.add(spaceId);
    void this.refreshInbox().catch(()=>undefined);
    this.activitySubs.get(spaceId)?.();
    this.activitySubs.delete(spaceId);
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

  /** Close the connection with an error (expired token, revoked device). */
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
    for (const unsub of this.activitySubs.values()) unsub();
    this.activitySubs.clear();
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

/** Assigns 1-based `seq` to legacy messages without an index before trimming to the last 1000 entries. */
function normalizeThreadMessages(all: readonly ShownMessage[]): ShownMessage[] {
  const start = Math.max(0, all.length - 1000);
  return all.slice(start).map((msg, idx) => (msg.seq !== undefined ? msg : { ...msg, seq: start + idx + 1 }));
}
