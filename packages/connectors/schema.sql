BEGIN;
CREATE SCHEMA IF NOT EXISTS meridian_connectors;

-- An empty database grants no access. Only the control plane provisions sources.
CREATE TABLE IF NOT EXISTS meridian_connectors.sessions (
  tenant text NOT NULL,
  connection_id text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('account','bot')),
  telegram_user bigint NOT NULL CHECK (telegram_user > 0),
  next_offset bigint NOT NULL DEFAULT 0 CHECK (next_offset >= 0),
  last_sync timestamptz,
  PRIMARY KEY (tenant, connection_id)
);

CREATE TABLE IF NOT EXISTS meridian_connectors.bindings (
  tenant text NOT NULL,
  binding_id uuid NOT NULL DEFAULT gen_random_uuid(),
  connection_id text NOT NULL,
  chat_id bigint NOT NULL CHECK (chat_id <> 0),
  owner_id text NOT NULL,
  audience text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','active','paused','revoked')),
  permit_id text,
  valid_until timestamptz,
  history_from timestamptz NOT NULL DEFAULT now(),
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  PRIMARY KEY (tenant, binding_id),
  FOREIGN KEY (tenant, connection_id) REFERENCES meridian_connectors.sessions,
  CHECK (state <> 'active' OR (length(trim(permit_id)) > 0 AND permit_id IS NOT NULL AND valid_until IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS meridian_connectors.messages (
  tenant text NOT NULL,
  binding_id uuid NOT NULL,
  generation integer NOT NULL,
  message_key text NOT NULL,
  revision bigint NOT NULL,
  deleted boolean NOT NULL,
  author text,
  sent bigint,
  body text,
  reply_key text,
  PRIMARY KEY (tenant, binding_id, generation, message_key),
  FOREIGN KEY (tenant, binding_id) REFERENCES meridian_connectors.bindings ON DELETE CASCADE,
  CHECK (deleted = (body IS NULL))
);

CREATE TABLE IF NOT EXISTS meridian_connectors.outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant text NOT NULL,
  binding_id uuid NOT NULL,
  generation integer NOT NULL,
  operation text NOT NULL CHECK (operation IN ('text','delete','lost')),
  message_key text,
  revision bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant, binding_id) REFERENCES meridian_connectors.bindings ON DELETE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sessions','bindings','messages','outbox'] LOOP
    EXECUTE format('ALTER TABLE meridian_connectors.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE meridian_connectors.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_access ON meridian_connectors.%I', t);
    EXECUTE format('CREATE POLICY tenant_access ON meridian_connectors.%I USING (tenant = current_setting(''mb.tenant'', true))', t);
  END LOOP;
END $$;

ALTER TABLE meridian_connectors.sessions DROP CONSTRAINT IF EXISTS sessions_telegram_user_mode_key;

-- A new approval owns a new binding. Revoked rows may be retained until purge.
ALTER TABLE meridian_connectors.bindings DROP CONSTRAINT IF EXISTS bindings_tenant_connection_id_chat_id_audience_key;
CREATE UNIQUE INDEX IF NOT EXISTS one_current_binding ON meridian_connectors.bindings
  (tenant, connection_id, chat_id, audience) WHERE state <> 'revoked';
ALTER TABLE meridian_connectors.outbox ADD COLUMN IF NOT EXISTS dispatched_at timestamptz;
ALTER TABLE meridian_connectors.outbox ADD COLUMN IF NOT EXISTS processed_at timestamptz;
CREATE INDEX IF NOT EXISTS chat_pending ON meridian_connectors.outbox(tenant,id) WHERE processed_at IS NULL;
ALTER TABLE meridian_connectors.messages ADD COLUMN IF NOT EXISTS indexed_id bigint;
ALTER TABLE meridian_connectors.messages ADD COLUMN IF NOT EXISTS embedding real[];
ALTER TABLE meridian_connectors.messages ADD COLUMN IF NOT EXISTS terms tsvector;
CREATE INDEX IF NOT EXISTS chat_terms ON meridian_connectors.messages USING gin(terms);
ALTER TABLE meridian_connectors.bindings ADD COLUMN IF NOT EXISTS media text[] NOT NULL DEFAULT '{}';
ALTER TABLE meridian_connectors.messages ADD COLUMN IF NOT EXISTS media_kind text;
ALTER TABLE meridian_connectors.messages ADD COLUMN IF NOT EXISTS media_name text;
ALTER TABLE meridian_connectors.messages ADD COLUMN IF NOT EXISTS media_mime text;
ALTER TABLE meridian_connectors.messages ADD COLUMN IF NOT EXISTS media_data bytea;
COMMIT;
