import { DEVICE_REVOKED_CHANNEL, SPACE_REVOKED_CHANNEL, type SpaceRevocationMessage } from "@megabrain/stream";
import type { Gateway } from "./server.js";

/** Подписчик Redis (ioredis в режиме subscribe). */
export interface RevocationSubscriber {
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  on(event: "message", fn: (channel: string, message: string) => void): unknown;
  off(event: "message", fn: (channel: string, message: string) => void): unknown;
}

function handleSpaceRevocation(gateway: Gateway, message: string): void {
  try {
    const parsed = JSON.parse(message) as Partial<SpaceRevocationMessage>;
    if (typeof parsed.kind === "string" && typeof parsed.tenant === "string" && typeof parsed.spaceId === "string") {
      void gateway.revokeSpace(parsed as SpaceRevocationMessage);
    }
  } catch {
    // чужое сообщение в канале — пропускаем
  }
}

/**
 * Шлюз слушает отзывы устройств (`mb:device-revoked`) и изменения доступа к общим пространствам
 * (`mb:space-revoked`): каждый экземпляр сбрасывает кэш и закрывает затронутые подписки.
 */
export async function followDeviceRevocations(gateway: Gateway, sub: RevocationSubscriber): Promise<() => Promise<void>> {
  const onMessage = (channel: string, message: string) => {
    if (channel === SPACE_REVOKED_CHANNEL) {
      handleSpaceRevocation(gateway, message);
      return;
    }
    if (channel !== DEVICE_REVOKED_CHANNEL) return;
    try {
      const { deviceId, revokedAt } = JSON.parse(message) as { deviceId?: unknown; revokedAt?: unknown };
      if (typeof deviceId === "string" && typeof revokedAt === "number") void gateway.revokeDevice(deviceId, revokedAt);
    } catch {
      // чужое сообщение в канале — пропускаем
    }
  };
  sub.on("message", onMessage);
  await sub.subscribe(DEVICE_REVOKED_CHANNEL);
  await sub.subscribe(SPACE_REVOKED_CHANNEL);
  return async () => {
    sub.off("message", onMessage);
    await sub.unsubscribe(DEVICE_REVOKED_CHANNEL);
    await sub.unsubscribe(SPACE_REVOKED_CHANNEL);
  };
}

/** Отдельная подписка шлюза на события отзыва и изменения ролей в Space (`mb:space-revoked`). */
export async function followSpaceRevocations(gateway: Gateway, sub: RevocationSubscriber): Promise<() => Promise<void>> {
  const onMessage = (channel: string, message: string) => {
    if (channel === SPACE_REVOKED_CHANNEL) handleSpaceRevocation(gateway, message);
  };
  sub.on("message", onMessage);
  await sub.subscribe(SPACE_REVOKED_CHANNEL);
  return async () => {
    sub.off("message", onMessage);
    await sub.unsubscribe(SPACE_REVOKED_CHANNEL);
  };
}
