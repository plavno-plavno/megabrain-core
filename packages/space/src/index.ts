/** Space service: user space, catalog, uploads, artifacts, grants (`user-space` spec). */
export const PACKAGE_NAME = "@megabrain/space";
export { buildSpaceServer, purgeExpiredInbox, type Caller, type ContextIndexingNotification, type SpaceServerOptions } from "./server.js";
export { migrate, migrateContext, migrateCore, ObjectStore, SpaceDb, toSpaceId, type ObjectStoreOptions } from "./store.js";
export {
  buildEffectiveContextPlan,
  ContextDb,
  filterChunksByAnchor,
  formatHalfvecLiteral,
  InMemoryContextStore,
  isSharedOrOrgScope,
  PostgresContextStore,
  scopeLevelWeight,
  type ContextChunkWrite,
  type ContextDbOptions,
  type ContextIndexState,
  type ContextStore,
  type ContextStoreSearchInput,
  type EffectiveContextPlan,
  type IndexedSourceRecord,
  type ReplaceSourceChunksInput,
  type StoredChunkRow,
  type UpsertSourceStatusInput,
} from "./context-store.js";
export { insertSpaceOutbox, SpaceOutboxRelay, type SpaceOutboxRow, type SpaceOutboxSink } from "./outbox.js";
export {
  createPgReconcileFileLister,
  reconcileSpaceContext,
  type ReconcileDeps,
  type ReconcileFileRow,
  type ReconcileStats,
} from "./context-reconcile.js";
export { extractDocumentBlocks, type ExtractBlocksInput, type ExtractBlocksResult } from "./block-extract.js";
export { buildContextualEmbeddingInput, chunkBlocksDocument, type BuiltChunk, type ChunkDocumentOptions } from "./chunker.js";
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
