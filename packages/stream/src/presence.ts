import type { Redis } from "ioredis";
import type { LocalToolName, WorkspaceRoot } from "@megabrain/contracts";

/**
 * Реестр присутствия устройств (design, решение 5): шлюз пишет, какие устройства подключены и что объявили
 * в `client.hello`; activity хода читает его и собирает локальные инструменты. Запись живёт недолго
 * и продлевается, пока соединение открыто, — упавший шлюз не оставляет «вечных» устройств.
 */
export interface DevicePresence {
  readonly deviceId: string;
  readonly capabilities: readonly LocalToolName[];
  readonly roots: readonly WorkspaceRoot[];
  /** Экземпляр шлюза и соединение — куда доставлять `device.call`. */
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

  /** Записывает или полностью заменяет объявление устройства (повторный `client.hello`). */
  async announce(tenant: string, userId: string, p: DevicePresence): Promise<void> {
    const key = this.key(tenant, userId);
    await this.redis.multi().hset(key, p.deviceId, JSON.stringify(p)).hexpire(key, this.ttlSec, "FIELDS", 1, p.deviceId).expire(key, this.ttlSec * 2).exec();
  }

  /** Продлевает запись открытого соединения. */
  async touch(tenant: string, userId: string, deviceId: string, connectionId: string): Promise<void> {
    const key = this.key(tenant, userId);
    const raw = await this.redis.hget(key, deviceId);
    if (!raw || (JSON.parse(raw) as DevicePresence).connectionId !== connectionId) return;
    await this.redis.multi().hexpire(key, this.ttlSec, "FIELDS", 1, deviceId).expire(key, this.ttlSec * 2).exec();
  }

  /** Удаляет устройство, если запись принадлежит этому соединению (новое соединение не затирается старым). */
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
