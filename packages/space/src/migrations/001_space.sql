-- Space service: catalog, uploads, grants, artifacts (design, decision 10; `user-space` spec).
-- Row-level security: the service accesses the database as role megabrain_space without BYPASSRLS and in each transaction
-- sets mb.tenant and mb.owner; rows belonging to other users remain invisible even if a query has a bug.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS spaces (
  tenant text NOT NULL,
  owner text NOT NULL,
  quota_bytes bigint NOT NULL DEFAULT 10737418240,
  quota_files integer NOT NULL DEFAULT 100000,
  inbox_retention_days integer NOT NULL DEFAULT 30,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, owner)
);

CREATE TABLE IF NOT EXISTS files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant text NOT NULL,
  owner text NOT NULL,
  path text NOT NULL,
  version_id text NOT NULL,
  size bigint NOT NULL,
  sha256 text NOT NULL,
  media_type text NOT NULL,
  author_user text NOT NULL,
  author_agent text,
  author_run text,
  sources jsonb NOT NULL DEFAULT '[]',
  current boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS files_current_path ON files (tenant, owner, path) WHERE current AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS files_prefix ON files (tenant, owner, path text_pattern_ops);

CREATE TABLE IF NOT EXISTS uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant text NOT NULL,
  owner text NOT NULL,
  target_path text NOT NULL,
  object_key text NOT NULL,
  max_bytes bigint NOT NULL,
  idempotency_key text NOT NULL,
  file_id uuid REFERENCES files(id),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant, owner, idempotency_key)
);

CREATE TABLE IF NOT EXISTS grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant text NOT NULL,
  owner text NOT NULL,
  run_id text NOT NULL,
  resource text NOT NULL,
  permission text NOT NULL DEFAULT 'read',
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS grants_run ON grants (tenant, owner, run_id);

CREATE TABLE IF NOT EXISTS artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant text NOT NULL,
  owner text NOT NULL,
  file_id uuid NOT NULL REFERENCES files(id),
  type text NOT NULL,
  title text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'megabrain_space') THEN
    CREATE ROLE megabrain_space LOGIN PASSWORD 'megabrain_space' NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON spaces, files, uploads, grants, artifacts TO megabrain_space;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['spaces', 'files', 'uploads', 'grants', 'artifacts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS owner_only ON %I', t);
    EXECUTE format(
      'CREATE POLICY owner_only ON %I USING (tenant = current_setting(''mb.tenant'', true) AND owner = current_setting(''mb.owner'', true)) '
      'WITH CHECK (tenant = current_setting(''mb.tenant'', true) AND owner = current_setting(''mb.owner'', true))', t);
  END LOOP;
END $$;
