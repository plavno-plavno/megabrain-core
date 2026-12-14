-- Isolated Context & Vector Storage schema (`space-context-stage-1`, concept §5 & §7).
-- Portable across Single-DB mode (MB_SPACE_DB) and Split-DB mode (dedicated MB_CONTEXT_DB):
-- ZERO foreign keys referencing `public.*` tables!

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE SCHEMA IF NOT EXISTS mb_context;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'megabrain_context') THEN
    CREATE ROLE megabrain_context LOGIN PASSWORD 'megabrain_context' NOSUPERUSER NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'megabrain_space') THEN
    EXECUTE 'GRANT megabrain_context TO megabrain_space';
  END IF;
END $$;

GRANT USAGE, CREATE ON SCHEMA mb_context TO megabrain_context;

CREATE TABLE IF NOT EXISTS mb_context.context_index_state (
  tenant              text        PRIMARY KEY,
  active_generation   integer     NOT NULL DEFAULT 0,
  active_dims         integer,
  active_model        text,
  building_generation integer,
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mb_context.indexed_sources (
  tenant           text        NOT NULL,
  scope            text        NOT NULL,
  origin_thread_id text,
  source_kind      text        NOT NULL
                   CHECK (source_kind IN ('file', 'audio', 'image', 'table', 'thread', 'connection')),
  source_id        text        NOT NULL,
  version_id       text        NOT NULL,
  sha256           text,
  title            text        NOT NULL DEFAULT '',
  media_type       text,
  status           text        NOT NULL
                   CHECK (status IN ('queued', 'indexing', 'ready', 'failed', 'deleted')),
  error_message    text,
  chunk_count      integer     NOT NULL DEFAULT 0,
  verified         boolean     NOT NULL DEFAULT false,
  sensitivity      text        NOT NULL DEFAULT 'internal'
                   CHECK (sensitivity IN ('public', 'internal', 'confidential')),
  expires_at       timestamptz,
  embed_model      text,
  embed_generation integer     NOT NULL DEFAULT 0,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, scope, source_kind, source_id)
);

CREATE INDEX IF NOT EXISTS idx_indexed_sources_scope_status
  ON mb_context.indexed_sources (tenant, scope, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_indexed_sources_sha
  ON mb_context.indexed_sources (tenant, scope, sha256)
  WHERE sha256 IS NOT NULL;

CREATE TABLE IF NOT EXISTS mb_context.context_chunks (
  tenant           text        NOT NULL,
  id               bigserial   PRIMARY KEY,
  scope            text        NOT NULL,
  origin_thread_id text,
  source_kind      text        NOT NULL,
  source_id        text        NOT NULL,
  version_id       text        NOT NULL,
  is_current       boolean     NOT NULL DEFAULT true,
  chunk_index      integer     NOT NULL,
  parent_id        text        NOT NULL DEFAULT '',
  modality         text        NOT NULL DEFAULT 'text',
  title            text        NOT NULL DEFAULT '',
  section_path     text        NOT NULL DEFAULT '',
  body             text        NOT NULL,
  anchor           jsonb       NOT NULL DEFAULT '{}'::jsonb,
  verified         boolean     NOT NULL DEFAULT false,
  embedding        halfvec,
  embed_model      text        NOT NULL DEFAULT '',
  embed_dims       integer     NOT NULL DEFAULT 0,
  embed_generation integer     NOT NULL DEFAULT 0,
  tsv_ru           tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('russian', coalesce(title, '') || ' ' || coalesce(section_path, '')), 'A') ||
    setweight(to_tsvector('russian', coalesce(body, '')), 'B')
  ) STORED,
  tsv_en           tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '') || ' ' || coalesce(section_path, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(body, '')), 'B')
  ) STORED,
  tsv_simple       tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(section_path, '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(body, '')), 'B')
  ) STORED,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_chunks_scope_source
  ON mb_context.context_chunks (tenant, scope, source_id, version_id, embed_generation);
CREATE INDEX IF NOT EXISTS idx_chunks_current_gen
  ON mb_context.context_chunks (tenant, scope, embed_generation)
  WHERE is_current = true;
CREATE INDEX IF NOT EXISTS idx_chunks_parent
  ON mb_context.context_chunks (tenant, scope, source_id, parent_id, chunk_index)
  WHERE is_current = true;
CREATE INDEX IF NOT EXISTS idx_chunks_tsv_ru
  ON mb_context.context_chunks USING GIN (tsv_ru)
  WHERE is_current = true;
CREATE INDEX IF NOT EXISTS idx_chunks_tsv_en
  ON mb_context.context_chunks USING GIN (tsv_en)
  WHERE is_current = true;
CREATE INDEX IF NOT EXISTS idx_chunks_tsv_simple
  ON mb_context.context_chunks USING GIN (tsv_simple)
  WHERE is_current = true;
CREATE INDEX IF NOT EXISTS idx_chunks_title_trgm
  ON mb_context.context_chunks USING GIN (title gin_trgm_ops)
  WHERE is_current = true;

CREATE TABLE IF NOT EXISTS mb_context.retrieval_log (
  tenant      text        NOT NULL,
  run_id      text        NOT NULL,
  turn_seq    integer     NOT NULL DEFAULT 0,
  mode        text        NOT NULL CHECK (mode IN ('ambient', 'tool')),
  scopes      text[]      NOT NULL DEFAULT '{}',
  chunk_ids   bigint[]    NOT NULL DEFAULT '{}',
  degraded    boolean     NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
) PARTITION BY RANGE (created_at);

CREATE TABLE IF NOT EXISTS mb_context.retrieval_log_default
  PARTITION OF mb_context.retrieval_log DEFAULT;

CREATE INDEX IF NOT EXISTS idx_retrieval_log_run
  ON mb_context.retrieval_log (tenant, run_id, created_at DESC);

ALTER TABLE mb_context.context_index_state OWNER TO megabrain_context;
ALTER TABLE mb_context.indexed_sources OWNER TO megabrain_context;
ALTER TABLE mb_context.context_chunks OWNER TO megabrain_context;
ALTER TABLE mb_context.retrieval_log OWNER TO megabrain_context;
ALTER TABLE mb_context.retrieval_log_default OWNER TO megabrain_context;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  mb_context.context_index_state,
  mb_context.indexed_sources,
  mb_context.context_chunks,
  mb_context.retrieval_log,
  mb_context.retrieval_log_default
TO megabrain_context;
GRANT USAGE, SELECT ON SEQUENCE mb_context.context_chunks_id_seq TO megabrain_context;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['context_index_state', 'indexed_sources', 'context_chunks', 'retrieval_log'] LOOP
    EXECUTE format('ALTER TABLE mb_context.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE mb_context.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS context_tenant ON mb_context.%I', t);
    EXECUTE format(
      'CREATE POLICY context_tenant ON mb_context.%I USING (tenant = current_setting(''mb.tenant'', true)) WITH CHECK (tenant = current_setting(''mb.tenant'', true))',
      t
    );
  END LOOP;
END $$;
