/** StreamPort: поток диалога в клиент на Redis Streams (design, решение 3). */
export const PACKAGE_NAME = "@megabrain/stream";
export { compareCursor, isCursor, RedisStreamPort, type ReadResult, type StreamPortOptions, type StreamRecord } from "./redis-stream.js";
export { StreamHub, type StreamListener, type SubscribeResult } from "./hub.js";
export { PresenceRegistry, type DevicePresence } from "./presence.js";
export { DEVICE_REVOKED_CHANNEL, DeviceRevocations } from "./revocations.js";
export { DeviceBridge, type PendingDeviceCall } from "./device-bridge.js";
