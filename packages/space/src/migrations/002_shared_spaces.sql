-- Эволюция Space-сервиса: общие пространства (collaborative-spaces).
-- Идемпотентна при повторном прогоне поверх `001_space.sql`: сохраняет существующие личные пространства
-- (`personal:{owner}`), включает RLS `space_scoped` по `mb.tenant` и `mb.space`, добавляет закрепление артефактов.

ALTER TABLE spaces
  ADD COLUMN IF NOT EXISTS space_id text,
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'personal',
  ADD COLUMN IF NOT EXISTS owner_user text;

ALTER TABLE files ADD COLUMN IF NOT EXISTS space_id text;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS space_id text;
ALTER TABLE grants ADD COLUMN IF NOT EXISTS space_id text;
ALTER TABLE artifacts
  ADD COLUMN IF NOT EXISTS space_id text,
  ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS pinned_by text,
  ADD COLUMN IF NOT EXISTS pinned_at timestamptz,
  ADD COLUMN IF NOT EXISTS thread_id text,
  ADD COLUMN IF NOT EXISTS tags jsonb NOT NULL DEFAULT '[]';

UPDATE spaces
   SET space_id = 'personal:' || owner,
       owner_user = COALESCE(owner_user, owner)
 WHERE space_id IS NULL AND owner IS NOT NULL;
UPDATE spaces SET owner_user = owner WHERE owner_user IS NULL AND owner IS NOT NULL;

UPDATE files SET space_id = 'personal:' || owner WHERE space_id IS NULL AND owner IS NOT NULL;
UPDATE uploads SET space_id = 'personal:' || owner WHERE space_id IS NULL AND owner IS NOT NULL;
UPDATE grants SET space_id = 'personal:' || owner WHERE space_id IS NULL AND owner IS NOT NULL;
UPDATE artifacts SET space_id = 'personal:' || owner WHERE space_id IS NULL AND owner IS NOT NULL;

ALTER TABLE spaces ALTER COLUMN space_id SET NOT NULL;
ALTER TABLE files ALTER COLUMN space_id SET NOT NULL;
ALTER TABLE files ALTER COLUMN owner DROP NOT NULL;
ALTER TABLE uploads ALTER COLUMN space_id SET NOT NULL;
ALTER TABLE uploads ALTER COLUMN owner DROP NOT NULL;
ALTER TABLE grants ALTER COLUMN space_id SET NOT NULL;
ALTER TABLE grants ALTER COLUMN owner DROP NOT NULL;
ALTER TABLE artifacts ALTER COLUMN space_id SET NOT NULL;
ALTER TABLE artifacts ALTER COLUMN owner DROP NOT NULL;

DO $$
DECLARE
  pk_def text;
BEGIN
  SELECT pg_get_indexdef(i.indexrelid)
    INTO pk_def
    FROM pg_index i
   WHERE i.indrelid = 'spaces'::regclass AND i.indisprimary;
  IF pk_def IS NOT NULL AND pk_def NOT LIKE '%(tenant, space_id)%' THEN
    ALTER TABLE spaces DROP CONSTRAINT spaces_pkey;
    ALTER TABLE spaces ADD PRIMARY KEY (tenant, space_id);
  END IF;
END $$;

ALTER TABLE spaces ALTER COLUMN owner DROP NOT NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relname = 'files_current_path' AND c.relkind = 'i'
      AND pg_get_indexdef(c.oid) LIKE '%owner%'
  ) THEN
    DROP INDEX files_current_path;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c
    WHERE c.relname = 'files_prefix' AND c.relkind = 'i'
      AND pg_get_indexdef(c.oid) LIKE '%owner%'
  ) THEN
    DROP INDEX files_prefix;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class c
    WHERE c.relname = 'grants_run' AND c.relkind = 'i'
      AND pg_get_indexdef(c.oid) LIKE '%owner%'
  ) THEN
    DROP INDEX grants_run;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS files_current_path ON files (tenant, space_id, path) WHERE current AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS files_prefix ON files (tenant, space_id, path text_pattern_ops);
ALTER TABLE uploads DROP CONSTRAINT IF EXISTS uploads_tenant_owner_idempotency_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS uploads_tenant_space_idempotency_key ON uploads (tenant, space_id, idempotency_key);
CREATE INDEX IF NOT EXISTS grants_run ON grants (tenant, space_id, run_id);

GRANT SELECT, INSERT, UPDATE, DELETE ON spaces, files, uploads, grants, artifacts TO megabrain_space;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['spaces', 'files', 'uploads', 'grants', 'artifacts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS owner_only ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS space_scoped ON %I', t);
    EXECUTE format(
      'CREATE POLICY space_scoped ON %I USING (tenant = current_setting(''mb.tenant'', true) AND space_id = current_setting(''mb.space'', true)) '
      'WITH CHECK (tenant = current_setting(''mb.tenant'', true) AND space_id = current_setting(''mb.space'', true))', t);
  END LOOP;
END $$;
