-- Performance indexes for Space DB (`perf-commonize-stage-1`).
-- Runs on primary OLTP Space DB; idempotent and independent of external schemas.

CREATE INDEX IF NOT EXISTS idx_artifacts_space_file
  ON artifacts (tenant, space_id, file_id);

CREATE INDEX IF NOT EXISTS idx_thread_mentions_user_space
  ON thread_mentions (tenant, user_id, space_id, thread_id, seq);

CREATE INDEX IF NOT EXISTS idx_space_outbox_tenant_pending
  ON space_outbox (tenant, id ASC)
  WHERE published_at IS NULL;
