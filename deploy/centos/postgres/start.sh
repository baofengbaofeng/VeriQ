#!/usr/bin/env bash
# An empty cluster per run. Only the in-container postgres OS account can
# bootstrap over the Unix socket. Mapped TCP connections always require SCRAM.
set -euo pipefail
umask 077
initdb --locale=C --encoding=UTF8 --auth-local=peer --auth-host=scram-sha-256 >/dev/null
printf '%s\n' 'host all all 0.0.0.0/0 scram-sha-256' >> "$PGDATA/pg_hba.conf"
exec postgres -k "$PGHOST" -h 0.0.0.0 -c max_connections=24 -c shared_buffers=32MB -c jit=off
