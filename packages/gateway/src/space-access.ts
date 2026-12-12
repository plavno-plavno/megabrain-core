import type { Redis } from "ioredis";
import { CortexRefusedError, type CortexClient } from "@megabrain/auth";
import type { InternalSpaceMember, UserSpaceSummary } from "@megabrain/contracts/cortex";

/** Port for checking user membership, role, and active Space list (for the gateway). */
export interface SpaceAccessPort {
  getMember(tenant: string, spaceId: string, userId: string): Promise<InternalSpaceMember | undefined>;
  listActiveSpaces?(tenant: string, userId: string): Promise<UserSpaceSummary[]>;
  invalidate(tenant: string, spaceId: string, userId?: string): Promise<void>;
  invalidateUserSpaces?(tenant: string, userId?: string): Promise<void>;
}

/**
 * Checks Space membership, roles, and active Space list via the internal cortex API with short-lived Redis caches:
 * - `mb:space-member:{tenant}:{spaceId}:{userId}` (TTL 60s)
 * - `mb:user-spaces:{tenant}:{userId}` (TTL 60s, filtered strictly to `status === "active"`)
 * Both caches are invalidated immediately on revocation events (`mb:space-revoked`).
 */
export class CortexSpaceAccess implements SpaceAccessPort {
  constructor(
    private readonly cortex: CortexClient,
    private readonly redis: Redis,
    private readonly ttlSec = 60,
    private readonly prefix = "mb:space-member:",
    private readonly userSpacesPrefix = "mb:user-spaces:",
  ) {}

  private key(tenant: string, spaceId: string, userId: string): string {
    return `${this.prefix}${tenant}:${spaceId}:${userId}`;
  }

  private userSpacesKey(tenant: string, userId: string): string {
    return `${this.userSpacesPrefix}${tenant}:${userId}`;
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

  async listActiveSpaces(tenant: string, userId: string): Promise<UserSpaceSummary[]> {
    const key = this.userSpacesKey(tenant, userId);
    const cached = await this.redis.get(key);
    if (cached) {
      return JSON.parse(cached) as UserSpaceSummary[];
    }
    let active: UserSpaceSummary[];
    try {
      const res = await this.cortex.listUserSpaces(userId);
      active = res.spaces.filter((s) => s.status === "active");
    } catch (e) {
      if (e instanceof CortexRefusedError) return [];
      throw e;
    }
    await this.redis.set(key, JSON.stringify(active), "EX", this.ttlSec);
    return active;
  }

  private async deletePattern(pattern: string): Promise<void> {
    let cursor = "0";
    do {
      const [next, keys] = await this.redis.scan(cursor, "MATCH", pattern, "COUNT", 100);
      cursor = next;
      if (keys.length > 0) await this.redis.del(...keys);
    } while (cursor !== "0");
  }

  async invalidate(tenant: string, spaceId: string, userId?: string): Promise<void> {
    if (spaceId === "*") {
      const pattern = userId ? `${this.prefix}${tenant}:*:${userId}` : `${this.prefix}${tenant}:*`;
      await this.deletePattern(pattern);
      return;
    }
    if (userId) {
      await this.redis.del(this.key(tenant, spaceId, userId));
      return;
    }
    await this.deletePattern(`${this.prefix}${tenant}:${spaceId}:*`);
  }

  async invalidateUserSpaces(tenant: string, userId?: string): Promise<void> {
    if (userId) {
      await this.redis.del(this.userSpacesKey(tenant, userId));
      return;
    }
    await this.deletePattern(`${this.userSpacesPrefix}${tenant}:*`);
  }
}
