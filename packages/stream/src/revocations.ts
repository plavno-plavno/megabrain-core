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
