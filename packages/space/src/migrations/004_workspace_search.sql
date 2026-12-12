-- Global workspace search index (`workspace-search` spec, concept §11.10).
-- Idempotent migration: enables `pg_trgm`, creates `search_documents` with bilingual stored
-- tsvector columns (`russian`, `english`, `simple`), GIN + B-tree indexes, and `FORCE ROW LEVEL SECURITY`
-- scoped by `mb.tenant`.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS search_documents (
  tenant          text        NOT NULL,
  scope           text        NOT NULL,
  entity_type     text        NOT NULL
                  CHECK (entity_type IN ('conversation', 'personal_message', 'thread', 'thread_message', 'file')),
  entity_id       text        NOT NULL,
  space_id        text,
  conversation_id text,
  thread_id       text,
  message_id      text,
  message_seq     integer,
  file_path       text,
  media_type      text,
  report_path     text,
  title           text        NOT NULL DEFAULT '',
  body            text        NOT NULL DEFAULT '',
  author_kind     text,
  author_id       text,
  author_name     text,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  tsv_ru          tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('russian', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('russian', coalesce(body, '')), 'B')
  ) STORED,
  tsv_en          tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(body, '')), 'B')
  ) STORED,
  tsv_simple      tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(body, '')), 'B')
  ) STORED,
  PRIMARY KEY (tenant, scope, entity_type, entity_id)
);

CREATE INDEX IF NOT EXISTS idx_search_documents_tsv_ru
  ON search_documents USING GIN (tsv_ru);
CREATE INDEX IF NOT EXISTS idx_search_documents_tsv_en
  ON search_documents USING GIN (tsv_en);
CREATE INDEX IF NOT EXISTS idx_search_documents_tsv_simple
  ON search_documents USING GIN (tsv_simple);
CREATE INDEX IF NOT EXISTS idx_search_documents_title_trgm
  ON search_documents USING GIN (title gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_search_documents_body_trgm
  ON search_documents USING GIN (body gin_trgm_ops);

CREATE INDEX IF NOT EXISTS idx_search_documents_scope_type_updated
  ON search_documents (tenant, scope, entity_type, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_search_documents_thread
  ON search_documents (tenant, scope, thread_id)
  WHERE thread_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_search_documents_conversation
  ON search_documents (tenant, scope, conversation_id, message_seq)
  WHERE conversation_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON search_documents TO megabrain_space;

ALTER TABLE search_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE search_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS search_tenant ON search_documents;
CREATE POLICY search_tenant ON search_documents
  USING (tenant = current_setting('mb.tenant', true))
  WITH CHECK (tenant = current_setting('mb.tenant', true));
