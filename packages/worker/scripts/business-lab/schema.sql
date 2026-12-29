-- Run as the owner of the local stand's erp database after installing mb_tasks.outbox.
CREATE SCHEMA mb_lab;
CREATE TABLE mb_lab.orders (
  id text PRIMARY KEY CHECK(id ~ '^D-1(0[1-9]|1[0-8])$'),
  data jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 0,
  operation text UNIQUE,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE mb_lab.changes (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  id text NOT NULL REFERENCES mb_lab.orders,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor text NOT NULL, fields text[] NOT NULL
);
GRANT USAGE ON SCHEMA mb_lab TO mb_lab_service;
GRANT SELECT,INSERT,UPDATE ON mb_lab.orders TO mb_lab_service;
GRANT SELECT,INSERT ON mb_lab.changes TO mb_lab_service;
GRANT USAGE ON SCHEMA mb_tasks TO mb_lab_service;
GRANT INSERT(tenant,source,object_key) ON mb_tasks.outbox TO mb_lab_service;
CREATE POLICY lab_events ON mb_tasks.outbox FOR INSERT TO mb_lab_service
  WITH CHECK(tenant='acme' AND source IN ('shipments','inventory','deals','notes','debt','overdue','metrics')
    AND object_key ~ '^D-1(0[1-9]|1[0-8])$');
