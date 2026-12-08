#!/bin/sh
# Пользователь только на чтение для MCP Toolbox; пароль — из окружения стенда.
set -eu
mysql -uroot -p"$MYSQL_ROOT_PASSWORD" <<SQL
CREATE USER 'hr_reader'@'%' IDENTIFIED BY '${DEMO_HR_READER_PASSWORD}';
GRANT SELECT ON hr.* TO 'hr_reader'@'%';
SQL
