#!/bin/sh
# Creates temporal and temporal_visibility databases and applies schemas for the server version.
# Postgres 12+ provides Advanced Visibility without Elasticsearch.
set -eu
TOOL="temporal-sql-tool --plugin postgres12 --ep ${POSTGRES_SEEDS} -u ${POSTGRES_USER} -p ${DB_PORT}"
for db in temporal temporal_visibility; do
  $TOOL --db "$db" create 2>/dev/null || echo "database $db already exists"
done
$TOOL --db temporal setup-schema -v 0.0 2>/dev/null || true
$TOOL --db temporal update-schema -d /etc/temporal/schema/postgresql/v12/temporal/versioned
$TOOL --db temporal_visibility setup-schema -v 0.0 2>/dev/null || true
$TOOL --db temporal_visibility update-schema -d /etc/temporal/schema/postgresql/v12/visibility/versioned
echo "temporal schema ready"
