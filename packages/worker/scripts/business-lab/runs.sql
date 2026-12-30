CREATE TABLE mb_lab.runs (
  id text PRIMARY KEY CHECK(id ~ '^task/lab/[0-9a-f]{32}$'),
  order_id text NOT NULL REFERENCES mb_lab.orders,
  created_at timestamptz NOT NULL DEFAULT now(),
  args jsonb NOT NULL,
  planning_tokens integer NOT NULL,
  report jsonb,
  result text,
  active boolean NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX one_lab_run ON mb_lab.runs(order_id) WHERE active;
GRANT SELECT, INSERT, UPDATE ON mb_lab.runs TO mb_lab_service;
