-- Performance indexes & duplicate index cleanup for Context DB (`perf-commonize-stage-1`).
-- Portable across Single-DB (MB_SPACE_DB) and Split-DB (MB_CONTEXT_DB): ZERO cross-schema foreign keys!

CREATE INDEX IF NOT EXISTS idx_context_snapshots_members_gin
  ON mb_context.context_snapshots USING GIN (members_json);

CREATE INDEX IF NOT EXISTS idx_chunks_conn_id
  ON mb_context.context_chunks (tenant, split_part(source_id, '/', 1))
  WHERE source_kind = 'connection';

CREATE INDEX IF NOT EXISTS idx_indexed_sources_conn_id
  ON mb_context.indexed_sources (tenant, split_part(source_id, '/', 1))
  WHERE source_kind = 'connection';

-- Remove redundant indexes introduced in 003_datasets_and_db_catalog.sql
-- (already covered by primary keys of mb_context.dataset_rows and mb_context.db_catalog_entries).
DROP INDEX IF EXISTS mb_context.idx_dataset_rows_dataset;
DROP INDEX IF EXISTS mb_context.idx_db_catalog_conn;
