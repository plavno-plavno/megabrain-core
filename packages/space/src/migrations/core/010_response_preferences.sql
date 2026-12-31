-- Fixed-choice response settings. No messages, snippets, embeddings or personal assessments.
CREATE TABLE IF NOT EXISTS response_preferences (
  tenant text NOT NULL, scope text NOT NULL CHECK (scope IN ('personal','space')),
  subject text NOT NULL, agent text NOT NULL CHECK (agent='harness'),
  learning boolean NOT NULL DEFAULT false CHECK (scope='personal' OR NOT learning),
  revision bigint NOT NULL DEFAULT 0,
  changed_ms bigint NOT NULL DEFAULT 0,
  last_request text NOT NULL DEFAULT '',
  PRIMARY KEY (tenant,scope,subject,agent)
);
CREATE TABLE IF NOT EXISTS response_preference_items (
  tenant text NOT NULL, scope text NOT NULL, subject text NOT NULL, agent text NOT NULL,
  category text NOT NULL, choice text NOT NULL,
  source text NOT NULL CHECK (source IN ('manual','observed','candidate')),
  votes smallint NOT NULL CHECK (votes BETWEEN 1 AND 3),
  expires_at timestamptz,
  PRIMARY KEY (tenant,scope,subject,agent,category,source),
  FOREIGN KEY (tenant,scope,subject,agent) REFERENCES response_preferences ON DELETE CASCADE,
  CHECK (source='manual' OR (scope='personal' AND expires_at IS NOT NULL)),
  CHECK ((category,choice) IN (
    ('length','brief'),('length','detailed'),('layout','steps'),('layout','table'),('layout','list'),
    ('layout','prose'),('tone','formal'),('tone','casual'),('tone','plain'),
    ('decision','options'),('decision','recommend'),('examples','yes'),('examples','no'),
    ('language','ru'),('language','en'),('currency','EUR'),('currency','USD'),('currency','RUB'),('currency','BYN'),
    ('risks','yes'),('risks','no')
  ))
);
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['response_preferences', 'response_preference_items'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('DROP POLICY IF EXISTS preference_scope ON %I',t);
    EXECUTE format(
      'CREATE POLICY preference_scope ON %I USING (
       tenant=current_setting(''mb.tenant'',true) AND scope=current_setting(''mb.preference_scope'',true)
       AND subject=current_setting(''mb.preference_subject'',true) AND agent=''harness'')', t);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I TO megabrain_space',t);
  END LOOP;
END $$;
