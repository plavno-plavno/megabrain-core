/** StreamPort: client-facing conversation stream backed by Redis Streams (design decision 3). */
export const PACKAGE_NAME = "@megabrain/stream";
export {
  compareCursor,
  compareParsedCursor,
  isCursor,
  parseCursor,
  RedisStreamPort,
  type ParsedCursor,
  type ReadResult,
  type StreamPortOptions,
  type StreamRecord,
} from "./redis-stream.js";
export { recordApproval, inboxStream } from "./approval-inbox.js";
export { StreamHub, type StreamListener, type SubscribeResult } from "./hub.js";
export { PresenceRegistry, SpacePresenceRegistry, type DevicePresence, type SpaceMemberPresence } from "./presence.js";
export {
  DEVICE_REVOKED_CHANNEL,
  SPACE_REVOKED_CHANNEL,
  DeviceRevocations,
  MemorySpaceRevocations,
  SpaceRevocations,
  type SpaceRevocationCheck,
  type SpaceRevocationMessage,
} from "./revocations.js";
export { DeviceBridge, type PendingDeviceCall } from "./device-bridge.js";
export {
  compactThreadPreview,
  computeOtherReadWatermark,
  MemoryThreadStateStore,
  type MarkReadInput,
  type MarkReadResult,
  type RecordThreadMessageInput,
  type ThreadReadMeta,
  type HistoryKey,
  type HistoryRows,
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
export {
  buildSearchHit,
  buildSearchSnippet,
  categoryOfEntityType,
  DEFAULT_SNIPPET_LENGTH,
  emptyCategoryTotals,
  extractSearchTokens,
  findHighlightSpans,
  formatMessageBodyForSearch,
  INDEXED_ENTITY_TYPES,
  inferFileSection,
  matchSpacesInMemory,
  MemoryWorkspaceSearchStore,
  mergeHighlightSpans,
  normalizeSearchQuery,
  sanitizeSearchText,
  scorePlainTextMatch,
  stripAttachmentsForSearch,
  trigramSimilarity,
  wordTrigramSimilarity,
  type IndexedEntityType,
  type SearchableSpaceSummary,
  type SearchDocumentInput,
  type SearchDocumentRow,
  type SearchStoreQuery,
  type SearchStoreResult,
  type WorkspaceSearchStore,
} from "./workspace-search.js";
