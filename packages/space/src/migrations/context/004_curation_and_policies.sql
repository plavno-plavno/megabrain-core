-- Stage 5: Curation metadata (`sensitivity`, `expires_at`), read-only role grants (`megabrain_context_ro`)
-- (`space-context-stage-5`, concept §§5.2, 6, 7, 12).
-- Portable across Single-DB (MB_SPACE_DB) and Split-DB (MB_CONTEXT_DB): ZERO cross-schema foreign keys!

ALTER TABLE mb_context.context_chunks
  ADD COLUMN IF NOT EXISTS sensitivity text NOT NULL DEFAULT 'internal';

ALTER TABLE mb_context.context_chunks
  DROP CONSTRAINT IF EXISTS context_chunks_sensitivity_check;

ALTER TABLE mb_context.context_chunks
  ADD CONSTRAINT context_chunks_sensitivity_check
  CHECK (sensitivity IN ('public', 'internal', 'confidential'));

ALTER TABLE mb_context.context_chunks
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;

ALTER TABLE mb_context.contexts
  ADD COLUMN IF NOT EXISTS sensitivity text NOT NULL DEFAULT 'internal';

ALTER TABLE mb_context.contexts
  DROP CONSTRAINT IF EXISTS contexts_sensitivity_check;

ALTER TABLE mb_context.contexts
  ADD CONSTRAINT contexts_sensitivity_check
  CHECK (sensitivity IN ('public', 'internal', 'confidential'));

ALTER TABLE mb_context.contexts
  ADD COLUMN IF NOT EXISTS expires_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_chunks_curation
  ON mb_context.context_chunks (tenant, scope, sensitivity, expires_at)
  WHERE is_current = true;

CREATE INDEX IF NOT EXISTS idx_sources_curation
  ON mb_context.indexed_sources (tenant, scope, verified, sensitivity, expires_at)
  WHERE status <> 'deleted';

-- Backfill denormalized curation attributes from indexed_sources onto existing chunks.
UPDATE mb_context.context_chunks c
SET verified = s.verified,
    sensitivity = s.sensitivity,
    expires_at = s.expires_at
FROM mb_context.indexed_sources s
WHERE c.tenant = s.tenant
  AND c.scope = s.scope
  AND c.source_kind = s.source_kind
  AND c.source_id = s.source_id;

-- Optional read-only role grants for MB_CONTEXT_DB_READ_URL deployments.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'megabrain_context_ro') THEN
    GRANT USAGE ON SCHEMA mb_context TO megabrain_context_ro;
    GRANT SELECT ON ALL TABLES IN SCHEMA mb_context TO megabrain_context_ro;
    ALTER DEFAULT PRIVILEGES FOR ROLE megabrain_context IN SCHEMA mb_context
      GRANT SELECT ON TABLES TO megabrain_context_ro;
  END IF;
END $$;
