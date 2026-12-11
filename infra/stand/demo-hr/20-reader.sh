#!/bin/sh
# Read-only user for MCP Toolbox; password comes from the stand environment.
set -eu
mysql -uroot -p"$MYSQL_ROOT_PASSWORD" <<SQL
CREATE USER 'hr_reader'@'%' IDENTIFIED BY '${DEMO_HR_READER_PASSWORD}';
GRANT SELECT ON hr.* TO 'hr_reader'@'%';
SQL
