#!/bin/sh
# Roles for MCP Toolbox: read (read-only by default) and order write. Passwords come from the stand environment.
set -eu
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -v reader="$DEMO_DB_READER_PASSWORD" -v writer="$DEMO_DB_WRITER_PASSWORD" <<'SQL'
CREATE ROLE erp_reader LOGIN PASSWORD :'reader';
ALTER ROLE erp_reader SET default_transaction_read_only = on;
ALTER ROLE erp_reader SET statement_timeout = '10s';
GRANT USAGE ON SCHEMA erp TO erp_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA erp TO erp_reader;
CREATE ROLE erp_writer LOGIN PASSWORD :'writer';
ALTER ROLE erp_writer SET statement_timeout = '10s';
GRANT USAGE ON SCHEMA erp TO erp_writer;
GRANT SELECT ON ALL TABLES IN SCHEMA erp TO erp_writer;
GRANT INSERT ON erp.orders, erp.order_lines TO erp_writer;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA erp TO erp_writer;
SQL
