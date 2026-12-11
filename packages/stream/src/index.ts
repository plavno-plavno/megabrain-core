/** StreamPort: client-facing conversation stream backed by Redis Streams (design decision 3). */
export const PACKAGE_NAME = "@megabrain/stream";
export { compareCursor, isCursor, RedisStreamPort, type ReadResult, type StreamPortOptions, type StreamRecord } from "./redis-stream.js";
export { StreamHub, type StreamListener, type SubscribeResult } from "./hub.js";
export { PresenceRegistry, SpacePresenceRegistry, type DevicePresence, type SpaceMemberPresence } from "./presence.js";
export { DEVICE_REVOKED_CHANNEL, SPACE_REVOKED_CHANNEL, DeviceRevocations, type SpaceRevocationMessage } from "./revocations.js";
export { DeviceBridge, type PendingDeviceCall } from "./device-bridge.js";
export {
  compactThreadPreview,
  computeOtherReadWatermark,
  MemoryThreadStateStore,
  type MarkReadInput,
  type MarkReadResult,
  type RecordThreadMessageInput,
  type ThreadReadMeta,
  type ThreadStatePort,
  type UpsertThreadInput,
} from "./thread-state.js";
export {
  MemorySpaceActivityBus,
  RedisSpaceActivityBus,
  spaceActivityChannel,
  type SpaceActivityBus,
  type SpaceActivityPayload,
  type ThreadDeletedActivityEvent,
} from "./space-activity.js";
