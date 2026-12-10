import type { Redis } from "ioredis";

/** Канал Redis, по которому шлюзы узнают об отозванных устройствах (`{ deviceId, revokedAt }`). */
export const DEVICE_REVOKED_CHANNEL = "mb:device-revoked";

/** Канал Redis, по которому шлюзы узнают об изменении доступа к Space или его архивации. */
export const SPACE_REVOKED_CHANNEL = "mb:space-revoked";

export interface SpaceRevocationMessage {
  readonly kind: "member_removed" | "member_role_changed" | "roster_changed" | "archived";
  readonly tenant: string;
  readonly spaceId: string;
  readonly userId?: string;
  readonly role?: string;
}

/**
 * Отозванные устройства (спека `client-gateway`, «Соединение привязано к зарегистрированному устройству»):
 * время отзыва по `deviceId` из события `device.revoked`. Токены устройства с `iat` не позже этого времени
 * отклоняются; новый вход после восстановления даёт токен с более поздним `iat`.
 */
export class DeviceRevocations {
  constructor(
    private readonly redis: Redis,
    /** Хранить не меньше срока жизни сессионного токена. */
    private readonly ttlSec = 2 * 3600,
    private readonly prefix = "mb:revoked-device:",
  ) {}

  async revoke(deviceId: string, revokedAtMs: number): Promise<void> {
    const key = this.prefix + deviceId;
    const prev = Number(await this.redis.get(key));
    if (!Number.isFinite(prev) || revokedAtMs > prev) await this.redis.set(key, String(revokedAtMs), "EX", this.ttlSec);
  }

  /** Токен с `iat` (секунды) выпущен не позже отзыва — недействителен. */
  async isRevoked(deviceId: string, iatSec: number): Promise<boolean> {
    const v = await this.redis.get(this.prefix + deviceId);
    if (v === null) return false;
    return iatSec * 1000 <= Number(v);
  }
}
