-- Install once in the source database. Each transaction inserts only a wake-up key.
CREATE SCHEMA mb_tasks;
CREATE TABLE mb_tasks.outbox (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  tenant text NOT NULL CHECK (tenant ~ '^[a-zA-Z0-9_-]{1,80}$'),
  source text NOT NULL CHECK (source ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  object_key text NOT NULL CHECK (object_key ~ '^[a-zA-Z0-9_.:-]{1,100}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX outbox_by_tenant ON mb_tasks.outbox(tenant, seq);
