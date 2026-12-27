#!/usr/bin/env bash
# Only for a fresh CI container. No persistent volume or network bootstrap.
set -euo pipefail
umask 077
test -r /run/veriq-init/init.sql
options=(--no-defaults --basedir=/opt/mysql --datadir=/var/lib/mysql/data
    --socket=/tmp/mysql.sock --pid-file=/tmp/mysql.pid --mysqlx=OFF
    --skip-name-resolve --innodb-buffer-pool-size=64M)
mysqld "${options[@]}" --initialize-insecure
# MySQL processes the read-only bootstrap before accepting TCP connections.
exec mysqld "${options[@]}" --init-file=/run/veriq-init/init.sql
