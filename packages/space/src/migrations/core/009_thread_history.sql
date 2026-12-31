-- Materialized public transcript rows. No draft events, versions, private tasks or receipts.
CREATE TABLE IF NOT EXISTS thread_history (
  tenant text NOT NULL,
  space_id text NOT NULL,
  thread_id text NOT NULL,
  seq integer NOT NULL CHECK (seq > 0),
  stream_cursor text NOT NULL,
  body jsonb NOT NULL CHECK (NOT (body ? 'versions') AND (body->>'seq')::integer = seq),
  PRIMARY KEY (tenant, space_id, thread_id, seq),
  FOREIGN KEY (tenant, space_id, thread_id) REFERENCES thread_index ON DELETE CASCADE
);
ALTER TABLE thread_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE thread_history FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS thread_history_scope ON thread_history;
CREATE POLICY thread_history_scope ON thread_history USING (
  tenant = current_setting('mb.tenant', true) AND space_id = current_setting('mb.space', true)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON thread_history TO megabrain_space;
