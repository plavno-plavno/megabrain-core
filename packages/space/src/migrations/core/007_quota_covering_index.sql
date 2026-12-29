-- Covering index for Space quota aggregation (`perf-commonize-stage-2`, Task 2.1).
-- Enables Index Only Scan in `checkQuota` (`SELECT coalesce(sum(size), 0), count(*) FROM files WHERE current AND deleted_at IS NULL`).
-- Runs on primary OLTP Space DB; idempotent and independent of external schemas.

CREATE INDEX IF NOT EXISTS idx_files_space_quota
  ON files (tenant, space_id) INCLUDE (size)
  WHERE current AND deleted_at IS NULL;
