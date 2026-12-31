-- Versioned buckets keep the bytes in object storage. Only unversioned
-- objects need a byte copy. A file revision is shared by all its grants.
CREATE TABLE IF NOT EXISTS file_snapshots (
  file_id uuid PRIMARY KEY REFERENCES files(id) ON DELETE CASCADE,
  tenant text NOT NULL, space_id text NOT NULL, path text NOT NULL,
  fallback bytea, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS file_snapshots_path ON file_snapshots(tenant,space_id,path);
ALTER TABLE file_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_snapshots FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS space_scoped ON file_snapshots;
CREATE POLICY space_scoped ON file_snapshots USING
  (tenant=current_setting('mb.tenant',true) AND space_id=current_setting('mb.space',true));
GRANT SELECT,INSERT,DELETE ON file_snapshots TO megabrain_space;
-- Deletion invalidates every old revision, including after a path is reused.
CREATE OR REPLACE FUNCTION forget_shared_file() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 DELETE FROM file_snapshots WHERE tenant=NEW.tenant AND space_id=NEW.space_id AND path=NEW.path;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS forget_shared_file ON files;
CREATE TRIGGER forget_shared_file AFTER UPDATE OF deleted_at ON files
 FOR EACH ROW WHEN (NEW.deleted_at IS NOT NULL) EXECUTE FUNCTION forget_shared_file();
