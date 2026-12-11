-- Projection of thread index, Top-2 Watermark read watermarks, and unread @mentions
-- (`thread-read-state` spec: without storing read cursors in Temporal).

CREATE TABLE IF NOT EXISTS thread_index (
  tenant             text        NOT NULL,
  space_id           text        NOT NULL,
  thread_id          text        NOT NULL,
  title              text        NOT NULL DEFAULT '',
  latest_seq         integer     NOT NULL DEFAULT 0,
  latest_msg_at      timestamptz NOT NULL DEFAULT now(),
  latest_author_kind text,
  latest_author_id   text,
  latest_author_name text,
  latest_preview     text,
  max_read_seq       integer     NOT NULL DEFAULT 0,
  max_read_by_user   text,
  second_read_seq    integer     NOT NULL DEFAULT 0,
  archived           boolean     NOT NULL DEFAULT false,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, space_id, thread_id)
);

CREATE INDEX IF NOT EXISTS idx_thread_index_space_active
  ON thread_index (tenant, space_id, latest_msg_at DESC)
  WHERE NOT archived;

CREATE TABLE IF NOT EXISTS thread_read_state (
  tenant          text        NOT NULL,
  space_id        text        NOT NULL,
  thread_id       text        NOT NULL,
  user_id         text        NOT NULL,
  last_read_seq   integer     NOT NULL DEFAULT 0,
  baseline_seq    integer     NOT NULL DEFAULT 0,
  notify_mode     text        NOT NULL DEFAULT 'all'
                  CHECK (notify_mode IN ('all', 'mentions', 'muted')),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, space_id, thread_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_thread_read_state_user_space
  ON thread_read_state (tenant, user_id, space_id, thread_id);

CREATE TABLE IF NOT EXISTS thread_mentions (
  tenant          text        NOT NULL,
  space_id        text        NOT NULL,
  thread_id       text        NOT NULL,
  user_id         text        NOT NULL,
  seq             integer     NOT NULL,
  message_id      text        NOT NULL,
  author_name     text        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, space_id, thread_id, user_id, seq)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON thread_index, thread_read_state, thread_mentions TO megabrain_space;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['thread_index', 'thread_read_state', 'thread_mentions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS thread_tenant ON %I', t);
    EXECUTE format(
      'CREATE POLICY thread_tenant ON %I USING (tenant = current_setting(''mb.tenant'', true)) '
      'WITH CHECK (tenant = current_setting(''mb.tenant'', true))', t);
  END LOOP;
END $$;
