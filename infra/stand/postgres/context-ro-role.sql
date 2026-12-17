-- Optional read-only role for Context DB read replicas (`MB_CONTEXT_DB_READ_URL`, Stage 5).
-- Safe and idempotent to run on both Single-DB (`megabrain`) and Split-DB (`megabrain_context`).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'megabrain_context_ro') THEN
    CREATE ROLE megabrain_context_ro LOGIN PASSWORD 'megabrain_context_ro' NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'mb_context') THEN
    GRANT USAGE ON SCHEMA mb_context TO megabrain_context_ro;
    GRANT SELECT ON ALL TABLES IN SCHEMA mb_context TO megabrain_context_ro;
    ALTER DEFAULT PRIVILEGES IN SCHEMA mb_context GRANT SELECT ON TABLES TO megabrain_context_ro;
  END IF;
END
$$;
