/** StreamPort: поток диалога в клиент на Redis Streams (design, решение 3). */
export const PACKAGE_NAME = "@megabrain/stream";
export { compareCursor, isCursor, RedisStreamPort, type ReadResult, type StreamPortOptions, type StreamRecord } from "./redis-stream.js";
export { StreamHub, type StreamListener, type SubscribeResult } from "./hub.js";
export { PresenceRegistry, SpacePresenceRegistry, type DevicePresence, type SpaceMemberPresence } from "./presence.js";
export { DEVICE_REVOKED_CHANNEL, SPACE_REVOKED_CHANNEL, DeviceRevocations, type SpaceRevocationMessage } from "./revocations.js";
export { DeviceBridge, type PendingDeviceCall } from "./device-bridge.js";
