import type { Redis } from "ioredis";

/** Redis channel notifying gateways about revoked devices (`{ deviceId, revokedAt }`). */
export const DEVICE_REVOKED_CHANNEL = "mb:device-revoked";

/** Redis channel notifying gateways about Space access changes or archival. */
export const SPACE_REVOKED_CHANNEL = "mb:space-revoked";

export interface SpaceRevocationMessage {
  readonly kind: "member_removed" | "member_role_changed" | "roster_changed" | "archived" | "user_disabled";
  readonly tenant: string;
  readonly spaceId: string;
  readonly userId?: string;
  readonly role?: string;
}

/**
 * Revoked devices (`client-gateway` spec, "Connection is bound to a registered device"):
 * revocation timestamp per `deviceId` from `device.revoked` events. Device tokens with `iat` <= this timestamp
 * are rejected; re-authenticating after recovery issues a token with a later `iat`.
 */
export class DeviceRevocations {
  constructor(
    private readonly redis: Redis,
    /** Retain for at least the session token lifetime. */
    private readonly ttlSec = 2 * 3600,
    private readonly prefix = "mb:revoked-device:",
  ) {}

  async revoke(deviceId: string, revokedAtMs: number): Promise<void> {
    const key = this.prefix + deviceId;
    const prev = Number(await this.redis.get(key));
    if (!Number.isFinite(prev) || revokedAtMs > prev) await this.redis.set(key, String(revokedAtMs), "EX", this.ttlSec);
  }

  /** Token with `iat` (seconds) issued at or before revocation — invalid. */
  async isRevoked(deviceId: string, iatSec: number): Promise<boolean> {
    const v = await this.redis.get(this.prefix + deviceId);
    if (v === null) return false;
    return iatSec * 1000 <= Number(v);
  }
}

function normalizeSpaceKey(spaceId: string): string {
  return spaceId.startsWith("shared:") ? spaceId.slice("shared:".length) : spaceId;
}

export interface SpaceRevocationCheck {
  readonly tenant: string;
  readonly spaceId: string;
  readonly userId: string;
  readonly iatSec?: number;
}

/**
 * Redis-backed revocation timestamps for Space memberships, archived Spaces, and disabled users
 * (`space-context-stage-1`: immediate `403` on `/v1/context/*` after `space.member_removed`).
 */
export class SpaceRevocations {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSec = 2 * 3600,
    private readonly prefix = "mb:revoked-space:",
  ) {}

  private memberKey(tenant: string, spaceId: string, userId: string): string {
    return `${this.prefix}m:${tenant}:${normalizeSpaceKey(spaceId)}:${userId}`;
  }

  private spaceKey(tenant: string, spaceId: string): string {
    return `${this.prefix}s:${tenant}:${normalizeSpaceKey(spaceId)}`;
  }

  private userKey(tenant: string, userId: string): string {
    return `${this.prefix}u:${tenant}:${userId}`;
  }

  private async bump(key: string, revokedAtMs: number): Promise<void> {
    const prev = Number(await this.redis.get(key));
    if (!Number.isFinite(prev) || revokedAtMs > prev) {
      await this.redis.set(key, String(revokedAtMs), "EX", this.ttlSec);
    }
  }

  async applyMessage(msg: SpaceRevocationMessage, revokedAtMs = Date.now()): Promise<void> {
    if (msg.kind === "member_removed" && msg.userId && msg.spaceId) {
      await this.bump(this.memberKey(msg.tenant, msg.spaceId, msg.userId), revokedAtMs);
    } else if (msg.kind === "archived" && msg.spaceId) {
      await this.bump(this.spaceKey(msg.tenant, msg.spaceId), revokedAtMs);
    } else if (msg.kind === "user_disabled" && msg.userId) {
      await this.bump(this.userKey(msg.tenant, msg.userId), revokedAtMs);
    }
  }

  async isRevoked(check: SpaceRevocationCheck): Promise<boolean> {
    const keys = [this.userKey(check.tenant, check.userId)];
    if (check.spaceId.startsWith("shared:") || !check.spaceId.startsWith("personal:")) {
      keys.push(this.spaceKey(check.tenant, check.spaceId), this.memberKey(check.tenant, check.spaceId, check.userId));
    }
    const values = await this.redis.mget(...keys);
    const issuedMs = check.iatSec !== undefined ? check.iatSec * 1000 : 0;
    for (const v of values) {
      if (v === null) continue;
      const revMs = Number(v);
      if (!Number.isFinite(revMs)) continue;
      if (check.iatSec === undefined || issuedMs <= revMs) return true;
    }
    return false;
  }
}

/** In-memory `SpaceRevocations` for unit tests and local Space server guards. */
export class MemorySpaceRevocations {
  private readonly map = new Map<string, number>();

  applyMessage(msg: SpaceRevocationMessage, revokedAtMs = Date.now()): void {
    const setMax = (k: string) => {
      const prev = this.map.get(k);
      if (prev === undefined || revokedAtMs > prev) this.map.set(k, revokedAtMs);
    };
    if (msg.kind === "member_removed" && msg.userId && msg.spaceId) {
      setMax(`m:${msg.tenant}:${normalizeSpaceKey(msg.spaceId)}:${msg.userId}`);
    } else if (msg.kind === "archived" && msg.spaceId) {
      setMax(`s:${msg.tenant}:${normalizeSpaceKey(msg.spaceId)}`);
    } else if (msg.kind === "user_disabled" && msg.userId) {
      setMax(`u:${msg.tenant}:${msg.userId}`);
    }
  }

  isRevoked(check: SpaceRevocationCheck): boolean {
    const keys = [`u:${check.tenant}:${check.userId}`];
    if (check.spaceId.startsWith("shared:") || !check.spaceId.startsWith("personal:")) {
      const sid = normalizeSpaceKey(check.spaceId);
      keys.push(`s:${check.tenant}:${sid}`, `m:${check.tenant}:${sid}:${check.userId}`);
    }
    const issuedMs = check.iatSec !== undefined ? check.iatSec * 1000 : 0;
    for (const k of keys) {
      const revMs = this.map.get(k);
      if (revMs !== undefined && (check.iatSec === undefined || issuedMs <= revMs)) return true;
    }
    return false;
  }
}
