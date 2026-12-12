/** Space service: user space, catalog, uploads, artifacts, grants (`user-space` spec). */
export const PACKAGE_NAME = "@megabrain/space";
export { buildSpaceServer, purgeExpiredInbox, type Caller, type SpaceServerOptions } from "./server.js";
export { migrate, ObjectStore, SpaceDb, toSpaceId, type ObjectStoreOptions } from "./store.js";
export { PostgresThreadStateStore } from "./thread-state.js";
export {
  PostgresWorkspaceSearchStore,
  type IndexedEntityType,
  type SearchDocumentInput,
  type SearchDocumentRow,
  type SearchStoreQuery,
  type SearchStoreResult,
  type WorkspaceSearchStore,
} from "./workspace-search.js";
export {
  extractSearchText,
  htmlToText,
  MAX_BINARY_EXTRACT_BYTES,
  MAX_INDEX_TEXT_BYTES,
  truncateUtf8Bytes,
  type ExtractSearchTextInput,
  type ExtractSearchTextResult,
} from "./text-extract.js";
export {
  backfillWorkspaceSearch,
  createPgBackfillFileSource,
  type BackfillDeps,
  type BackfillFileRow,
  type BackfillFileSource,
  type BackfillPersonalConversation,
  type BackfillScopeRef,
  type BackfillSpaceThread,
  type BackfillStats,
  type BackfillTranscriptSource,
} from "./search-backfill.js";
