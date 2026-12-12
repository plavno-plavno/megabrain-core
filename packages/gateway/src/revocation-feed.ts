import { DEVICE_REVOKED_CHANNEL, SPACE_REVOKED_CHANNEL, type SpaceRevocationMessage } from "@megabrain/stream";
import type { Gateway } from "./server.js";

/** Redis subscriber (ioredis in subscribe mode). */
export interface RevocationSubscriber {
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  on(event: "message", fn: (channel: string, message: string) => void): unknown;
  off(event: "message", fn: (channel: string, message: string) => void): unknown;
}

function handleSpaceRevocation(gateway: Gateway, message: string): void {
  try {
    const parsed = JSON.parse(message) as Partial<SpaceRevocationMessage>;
    const spaceId = typeof parsed.spaceId === "string" ? parsed.spaceId : parsed.kind === "user_disabled" ? "*" : undefined;
    if (typeof parsed.kind === "string" && typeof parsed.tenant === "string" && typeof spaceId === "string") {
      void gateway.revokeSpace({ ...parsed, spaceId } as SpaceRevocationMessage);
    }
  } catch {
    // message for another recipient on the channel — skip
  }
}

/**
 * The gateway listens for device revocations (`mb:device-revoked`) and shared space access changes
 * (`mb:space-revoked`): each instance invalidates its cache and closes affected subscriptions.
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
      // message for another recipient on the channel — skip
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

/** Dedicated gateway subscription for Space revocation and role-change events (`mb:space-revoked`). */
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
