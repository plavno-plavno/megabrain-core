import type { Redis } from "ioredis";
import { CortexRefusedError, type CortexClient } from "@megabrain/auth";
import type { InternalSpaceMember } from "@megabrain/contracts/cortex";

/** Порт проверки членства и роли пользователя в Space (для шлюза). */
export interface SpaceAccessPort {
  getMember(tenant: string, spaceId: string, userId: string): Promise<InternalSpaceMember | undefined>;
  invalidate(tenant: string, spaceId: string, userId?: string): Promise<void>;
}

/**
 * Проверка членства и роли в Space через внутренний API cortex с кратковременным Redis-кэшем
 * (`mb:space-member:{tenant}:{spaceId}:{userId}`, TTL 60 с) и сбросом при событиях отзыва.
 */
export class CortexSpaceAccess implements SpaceAccessPort {
  constructor(
    private readonly cortex: CortexClient,
    private readonly redis: Redis,
    private readonly ttlSec = 60,
    private readonly prefix = "mb:space-member:",
  ) {}

  private key(tenant: string, spaceId: string, userId: string): string {
    return `${this.prefix}${tenant}:${spaceId}:${userId}`;
  }

  async getMember(tenant: string, spaceId: string, userId: string): Promise<InternalSpaceMember | undefined> {
    const key = this.key(tenant, spaceId, userId);
    const cached = await this.redis.get(key);
    if (cached) {
      return JSON.parse(cached) as InternalSpaceMember;
    }
    let member: InternalSpaceMember;
    try {
      member = await this.cortex.getSpaceMember(spaceId, userId);
    } catch (e) {
      if (e instanceof CortexRefusedError) return undefined;
      throw e;
    }
    await this.redis.set(key, JSON.stringify(member), "EX", this.ttlSec);
    return member;
  }

  async invalidate(tenant: string, spaceId: string, userId?: string): Promise<void> {
    if (userId) {
      await this.redis.del(this.key(tenant, spaceId, userId));
      return;
    }
    const pattern = `${this.prefix}${tenant}:${spaceId}:*`;
    let cursor = "0";
    do {
      const [next, keys] = await this.redis.scan(cursor, "MATCH", pattern, "COUNT", 100);
      cursor = next;
      if (keys.length > 0) await this.redis.del(...keys);
    } while (cursor !== "0");
  }
}
