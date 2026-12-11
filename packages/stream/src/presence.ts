import type { Redis } from "ioredis";
import type { LocalToolName, WorkspaceRoot } from "@megabrain/contracts";

/**
 * Device presence registry (design decision 5): gateways record connected devices and their `client.hello`
 * capabilities; the turn activity reads it to collect local tools. Records are short-lived and renewed while
 * the connection stays open, preventing crashed gateways from leaving stale devices behind.
 */
export interface DevicePresence {
  readonly deviceId: string;
  readonly capabilities: readonly LocalToolName[];
  readonly roots: readonly WorkspaceRoot[];
  /** Gateway instance and connection ID where `device.call` should be delivered. */
  readonly gatewayId: string;
  readonly connectionId: string;
  readonly updatedAt: number;
}

export class PresenceRegistry {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSec = 60,
    private readonly prefix = "mb:presence:",
  ) {}

  private key(tenant: string, userId: string): string {
    return `${this.prefix}${tenant}:${userId}`;
  }

  /** Writes or fully replaces a device announcement (repeated `client.hello`). */
  async announce(tenant: string, userId: string, p: DevicePresence): Promise<void> {
    const key = this.key(tenant, userId);
    await this.redis.multi().hset(key, p.deviceId, JSON.stringify(p)).hexpire(key, this.ttlSec, "FIELDS", 1, p.deviceId).expire(key, this.ttlSec * 2).exec();
  }

  /** Renews the TTL of an open connection record. */
  async touch(tenant: string, userId: string, deviceId: string, connectionId: string): Promise<void> {
    const key = this.key(tenant, userId);
    const raw = await this.redis.hget(key, deviceId);
    if (!raw || (JSON.parse(raw) as DevicePresence).connectionId !== connectionId) return;
    await this.redis.multi().hexpire(key, this.ttlSec, "FIELDS", 1, deviceId).expire(key, this.ttlSec * 2).exec();
  }

  /** Removes the device if the record belongs to this connection (prevents an old connection from overwriting a new one). */
  async leave(tenant: string, userId: string, deviceId: string, connectionId: string): Promise<void> {
    const key = this.key(tenant, userId);
    const raw = await this.redis.hget(key, deviceId);
    if (raw && (JSON.parse(raw) as DevicePresence).connectionId === connectionId) await this.redis.hdel(key, deviceId);
  }

  async get(tenant: string, userId: string, deviceId: string): Promise<DevicePresence | undefined> {
    const raw = await this.redis.hget(this.key(tenant, userId), deviceId);
    return raw ? (JSON.parse(raw) as DevicePresence) : undefined;
  }

  async list(tenant: string, userId: string): Promise<DevicePresence[]> {
    const all = await this.redis.hgetall(this.key(tenant, userId));
    return Object.values(all).map((v) => JSON.parse(v) as DevicePresence);
  }
}

/** Member presence in a shared space (`mb:space-presence:{tenant}:{spaceId}`). */
export interface SpaceMemberPresence {
  readonly userId: string;
  readonly userName?: string;
  readonly gatewayId: string;
  readonly connectionId: string;
  readonly joinedAt: number;
  readonly updatedAt: number;
}

/** Space member presence registry; each field's TTL is renewed by an active connection. */
export class SpacePresenceRegistry {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSec = 60,
    private readonly prefix = "mb:space-presence:",
  ) {}

  private key(tenant: string, spaceId: string): string {
    return `${this.prefix}${tenant}:${spaceId}`;
  }

  private field(userId: string, connectionId: string): string {
    return `${userId}:${connectionId}`;
  }

  async join(tenant: string, spaceId: string, p: SpaceMemberPresence): Promise<void> {
    const key = this.key(tenant, spaceId);
    const field = this.field(p.userId, p.connectionId);
    await this.redis.multi().hset(key, field, JSON.stringify(p)).hexpire(key, this.ttlSec, "FIELDS", 1, field).expire(key, this.ttlSec * 2).exec();
  }

  async touch(tenant: string, spaceId: string, userId: string, connectionId: string): Promise<void> {
    const key = this.key(tenant, spaceId);
    const field = this.field(userId, connectionId);
    const raw = await this.redis.hget(key, field);
    if (!raw) return;
    await this.redis.multi().hexpire(key, this.ttlSec, "FIELDS", 1, field).expire(key, this.ttlSec * 2).exec();
  }

  async leave(tenant: string, spaceId: string, userId: string, connectionId: string): Promise<void> {
    await this.redis.hdel(this.key(tenant, spaceId), this.field(userId, connectionId));
  }

  async list(tenant: string, spaceId: string): Promise<SpaceMemberPresence[]> {
    const all = await this.redis.hgetall(this.key(tenant, spaceId));
    return Object.values(all).map((v) => JSON.parse(v) as SpaceMemberPresence);
  }
}
