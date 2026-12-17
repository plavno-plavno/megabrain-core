-- Stage 4: Editable PG Datasets & DB Semantic Catalog (`space-context-stage-4`, concept §§7, 8, 9.2).
-- Portable across Single-DB (MB_SPACE_DB) and Split-DB (MB_CONTEXT_DB): ZERO cross-schema foreign keys!
-- Every table enforces FORCE ROW LEVEL SECURITY by `tenant = current_setting('mb.tenant', true)`.

CREATE TABLE IF NOT EXISTS mb_context.datasets (
  tenant        text        NOT NULL,
  id            text        NOT NULL,
  scope         text        NOT NULL,
  name          text        NOT NULL,
  description   text        NOT NULL DEFAULT '',
  schema_json   jsonb       NOT NULL DEFAULT '[]'::jsonb,
  row_count     integer     NOT NULL DEFAULT 0,
  version_id    text        NOT NULL,
  created_by    text        NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  archived_at   timestamptz,
  PRIMARY KEY (tenant, id)
);

CREATE INDEX IF NOT EXISTS idx_datasets_scope_active
  ON mb_context.datasets (tenant, scope, updated_at DESC)
  WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS mb_context.dataset_rows (
  tenant        text        NOT NULL,
  dataset_id    text        NOT NULL,
  row_index     integer     NOT NULL,
  data          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, dataset_id, row_index),
  FOREIGN KEY (tenant, dataset_id) REFERENCES mb_context.datasets (tenant, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_dataset_rows_dataset
  ON mb_context.dataset_rows (tenant, dataset_id, row_index);

CREATE TABLE IF NOT EXISTS mb_context.db_catalog_entries (
  tenant              text        NOT NULL,
  connection_id       text        NOT NULL,
  scope               text        NOT NULL,
  engine              text        NOT NULL,
  title               text        NOT NULL DEFAULT '',
  schema_name         text        NOT NULL DEFAULT 'public',
  table_name          text        NOT NULL,
  columns_json        jsonb       NOT NULL DEFAULT '[]'::jsonb,
  foreign_keys_json   jsonb       NOT NULL DEFAULT '[]'::jsonb,
  description         text        NOT NULL DEFAULT '',
  sample_queries_json jsonb       NOT NULL DEFAULT '[]'::jsonb,
  allowed_tools       text[]      NOT NULL DEFAULT '{}'::text[],
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, connection_id, scope, schema_name, table_name)
);

CREATE INDEX IF NOT EXISTS idx_db_catalog_scope_conn
  ON mb_context.db_catalog_entries (tenant, scope, connection_id);

CREATE INDEX IF NOT EXISTS idx_db_catalog_conn
  ON mb_context.db_catalog_entries (tenant, connection_id);

ALTER TABLE mb_context.datasets OWNER TO megabrain_context;
ALTER TABLE mb_context.dataset_rows OWNER TO megabrain_context;
ALTER TABLE mb_context.db_catalog_entries OWNER TO megabrain_context;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  mb_context.datasets,
  mb_context.dataset_rows,
  mb_context.db_catalog_entries
TO megabrain_context;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['datasets', 'dataset_rows', 'db_catalog_entries'] LOOP
    EXECUTE format('ALTER TABLE mb_context.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE mb_context.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS context_tenant ON mb_context.%I', t);
    EXECUTE format(
      'CREATE POLICY context_tenant ON mb_context.%I USING (tenant = current_setting(''mb.tenant'', true)) WITH CHECK (tenant = current_setting(''mb.tenant'', true))',
      t
    );
  END LOOP;
END $$;
