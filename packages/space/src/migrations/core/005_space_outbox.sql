-- Space transactional outbox and thread origin tracking (`space-context-stage-1`, concept §5.2).
-- Runs on MB_SPACE_DB (primary OLTP DB) and NEVER requires `pgvector`.

ALTER TABLE files ADD COLUMN IF NOT EXISTS origin_thread_id text;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS origin_thread_id text;

CREATE TABLE IF NOT EXISTS space_outbox (
  id            bigserial   PRIMARY KEY,
  tenant        text        NOT NULL,
  scope         text        NOT NULL,
  event_type    text        NOT NULL,
  payload       jsonb       NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  attempts      integer     NOT NULL DEFAULT 0,
  last_error    text
);

CREATE INDEX IF NOT EXISTS idx_space_outbox_pending
  ON space_outbox (id ASC)
  WHERE published_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_space_outbox_tenant_created
  ON space_outbox (tenant, created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON space_outbox TO megabrain_space;
GRANT USAGE, SELECT ON SEQUENCE space_outbox_id_seq TO megabrain_space;

ALTER TABLE space_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE space_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS space_outbox_tenant ON space_outbox;
CREATE POLICY space_outbox_tenant ON space_outbox
  USING (tenant = current_setting('mb.tenant', true))
  WITH CHECK (tenant = current_setting('mb.tenant', true));
