-- Stage 3: Named Contexts, Member Links, Live/Snapshot Sharing (`space-context-stage-3`, concept §7 & §10).
-- Portable across Single-DB (MB_SPACE_DB) and Split-DB (MB_CONTEXT_DB): ZERO cross-schema foreign keys!
-- Every table enforces FORCE ROW LEVEL SECURITY by `tenant = current_setting('mb.tenant', true)`.

CREATE TABLE IF NOT EXISTS mb_context.contexts (
  tenant        text        NOT NULL,
  id            text        NOT NULL,
  level         text        NOT NULL CHECK (level IN ('personal', 'thread', 'space', 'department', 'company')),
  scope_id      text        NOT NULL,
  thread_id     text,
  name          text        NOT NULL,
  description   text        NOT NULL DEFAULT '',
  rules         jsonb       NOT NULL DEFAULT '{}'::jsonb,
  is_default    boolean     NOT NULL DEFAULT false,
  verified      boolean     NOT NULL DEFAULT false,
  created_by    text        NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  archived_at   timestamptz,
  PRIMARY KEY (tenant, id)
);

CREATE INDEX IF NOT EXISTS idx_contexts_scope_active
  ON mb_context.contexts (tenant, scope_id, updated_at DESC)
  WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS mb_context.context_members (
  tenant         text        NOT NULL,
  context_id     text        NOT NULL,
  ref_type       text        NOT NULL CHECK (ref_type IN ('file', 'prefix', 'thread', 'connection', 'dataset', 'context')),
  ref_scope      text        NOT NULL,
  ref_id         text        NOT NULL,
  pinned_version text,
  label          text,
  added_by       text        NOT NULL,
  added_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, context_id, ref_type, ref_scope, ref_id),
  FOREIGN KEY (tenant, context_id) REFERENCES mb_context.contexts (tenant, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_context_members_ref
  ON mb_context.context_members (tenant, ref_scope, ref_id);

CREATE TABLE IF NOT EXISTS mb_context.context_snapshots (
  tenant        text        NOT NULL,
  id            text        NOT NULL,
  context_id    text        NOT NULL,
  members_json  jsonb       NOT NULL DEFAULT '[]'::jsonb,
  created_by    text        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, id),
  FOREIGN KEY (tenant, context_id) REFERENCES mb_context.contexts (tenant, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_context_snapshots_context
  ON mb_context.context_snapshots (tenant, context_id, created_at DESC);

CREATE TABLE IF NOT EXISTS mb_context.context_shares (
  tenant        text        NOT NULL,
  id            text        NOT NULL,
  context_id    text        NOT NULL,
  mode          text        NOT NULL CHECK (mode IN ('live', 'snapshot')),
  snapshot_id   text,
  target_type   text        NOT NULL CHECK (target_type IN ('conversation', 'thread', 'space', 'user', 'department')),
  target_id     text        NOT NULL,
  permissions   text[]      NOT NULL DEFAULT '{search,read}',
  can_reshare   boolean     NOT NULL DEFAULT false,
  granted_by    text        NOT NULL,
  expires_at    timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant, id),
  FOREIGN KEY (tenant, context_id) REFERENCES mb_context.contexts (tenant, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant, snapshot_id) REFERENCES mb_context.context_snapshots (tenant, id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_context_shares_target_active
  ON mb_context.context_shares (tenant, target_type, target_id)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_context_shares_context_active
  ON mb_context.context_shares (tenant, context_id)
  WHERE revoked_at IS NULL;

ALTER TABLE mb_context.contexts OWNER TO megabrain_context;
ALTER TABLE mb_context.context_members OWNER TO megabrain_context;
ALTER TABLE mb_context.context_snapshots OWNER TO megabrain_context;
ALTER TABLE mb_context.context_shares OWNER TO megabrain_context;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  mb_context.contexts,
  mb_context.context_members,
  mb_context.context_snapshots,
  mb_context.context_shares
TO megabrain_context;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['contexts', 'context_members', 'context_snapshots', 'context_shares'] LOOP
    EXECUTE format('ALTER TABLE mb_context.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE mb_context.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS context_tenant ON mb_context.%I', t);
    EXECUTE format(
      'CREATE POLICY context_tenant ON mb_context.%I USING (tenant = current_setting(''mb.tenant'', true)) WITH CHECK (tenant = current_setting(''mb.tenant'', true))',
      t
    );
  END LOOP;
END $$;
