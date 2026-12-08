import { DEVICE_REVOKED_CHANNEL } from "@megabrain/stream";
import type { Gateway } from "./server.js";

/** Подписчик Redis (ioredis в режиме subscribe). */
export interface RevocationSubscriber {
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  on(event: "message", fn: (channel: string, message: string) => void): unknown;
  off(event: "message", fn: (channel: string, message: string) => void): unknown;
}

/**
 * Шлюз слушает отзывы устройств (спека `client-gateway`, «Устройство отозвано»): обработчик события cortex
 * `device.revoked` публикует их в `mb:device-revoked`, каждый экземпляр закрывает соединения устройства.
 */
export async function followDeviceRevocations(gateway: Gateway, sub: RevocationSubscriber): Promise<() => Promise<void>> {
  const onMessage = (channel: string, message: string) => {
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
  return async () => {
    sub.off("message", onMessage);
    await sub.unsubscribe(DEVICE_REVOKED_CHANNEL);
  };
}
