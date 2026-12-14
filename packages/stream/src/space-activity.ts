import type { Redis } from "ioredis";
import type { ContextIndexingEvent, ThreadActivityEvent, ThreadReadWatermarkEvent } from "@megabrain/contracts";

export interface ThreadDeletedActivityEvent {
  readonly type: "thread.deleted_activity";
  readonly spaceId: string;
  readonly threadId: string;
}

export type SpaceActivityPayload =
  | ThreadActivityEvent
  | ThreadReadWatermarkEvent
  | ThreadDeletedActivityEvent
  | ContextIndexingEvent;

export interface SpaceActivityBus {
  publish(tenant: string, spaceId: string, event: SpaceActivityPayload): Promise<void>;
  subscribe(tenant: string, spaceId: string, onEvent: (event: SpaceActivityPayload) => void): () => void;
  close?(): Promise<void>;
}

/** Redis Pub/Sub channel name for ephemeral O(1) Space thread activity broadcasts. */
export function spaceActivityChannel(tenant: string, spaceId: string): string {
  return `mb:space-activity:${tenant}:${spaceId}`;
}

/**
 * Space activity bus over a single multiplexed Redis Pub/Sub subscriber per gateway,
 * reference-counted by `(tenant, spaceId)`.
 */
export class RedisSpaceActivityBus implements SpaceActivityBus {
  private readonly listeners = new Map<string, Set<(event: SpaceActivityPayload) => void>>();
  private readonly onRedisMessage = (channel: string, raw: string) => {
    const set = this.listeners.get(channel);
    if (!set?.size) return;
    let parsed: SpaceActivityPayload;
    try {
      parsed = JSON.parse(raw) as SpaceActivityPayload;
    } catch {
      return;
    }
    for (const cb of set) cb(parsed);
  };

  constructor(
    private readonly pub: Redis,
    private readonly sub?: Redis,
  ) {
    this.sub?.on("message", this.onRedisMessage);
  }

  async publish(tenant: string, spaceId: string, event: SpaceActivityPayload): Promise<void> {
    await this.pub.publish(spaceActivityChannel(tenant, spaceId), JSON.stringify(event));
  }

  subscribe(tenant: string, spaceId: string, onEvent: (event: SpaceActivityPayload) => void): () => void {
    const ch = spaceActivityChannel(tenant, spaceId);
    let set = this.listeners.get(ch);
    const first = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.listeners.set(ch, set);
    }
    set.add(onEvent);
    if (first && this.sub) {
      void this.sub.subscribe(ch).catch(() => undefined);
    }
    return () => {
      const cur = this.listeners.get(ch);
      if (!cur) return;
      cur.delete(onEvent);
      if (cur.size === 0) {
        this.listeners.delete(ch);
        if (this.sub) void this.sub.unsubscribe(ch).catch(() => undefined);
      }
    };
  }

  async close(): Promise<void> {
    this.listeners.clear();
    if (this.sub) {
      this.sub.off("message", this.onRedisMessage);
      this.sub.disconnect();
    }
  }
}

/** Lightweight in-memory `SpaceActivityBus` implementation for unit and gateway tests without Redis. */
export class MemorySpaceActivityBus implements SpaceActivityBus {
  private readonly listeners = new Map<string, Set<(event: SpaceActivityPayload) => void>>();

  async publish(tenant: string, spaceId: string, event: SpaceActivityPayload): Promise<void> {
    const set = this.listeners.get(spaceActivityChannel(tenant, spaceId));
    if (!set) return;
    for (const cb of [...set]) cb(event);
  }

  subscribe(tenant: string, spaceId: string, onEvent: (event: SpaceActivityPayload) => void): () => void {
    const ch = spaceActivityChannel(tenant, spaceId);
    let set = this.listeners.get(ch);
    if (!set) {
      set = new Set();
      this.listeners.set(ch, set);
    }
    set.add(onEvent);
    return () => {
      const cur = this.listeners.get(ch);
      if (!cur) return;
      cur.delete(onEvent);
      if (cur.size === 0) this.listeners.delete(ch);
    };
  }
}
