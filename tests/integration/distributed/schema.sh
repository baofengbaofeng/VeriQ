#!/usr/bin/env bash
# Drift probe only for a new throwaway MySQL schema. Use a private defaults file for the client.
set -euo pipefail
umask 077
: "${MYSQL_DEFAULTS:?}" "${VERIQ_DATABASE_URL:?}"
schema=${VERIQ_DATABASE_URL##*/}
[[ $schema =~ ^veriq_drift_[a-z0-9_]+_test$ && $VERIQ_DATABASE_URL == mysql://*@127.0.0.1:*/* ]]
port=${VERIQ_DATABASE_URL##*@127.0.0.1:}
port=${port%%/*}
[[ $port =~ ^[0-9]{1,5}$ ]]
admin="${CARGO_TARGET_DIR:-target}/debug/veriq-admin"
db() {
    mysql --defaults-extra-file="$MYSQL_DEFAULTS" --protocol=TCP --host=127.0.0.1 --port="$port" --database="$schema" --batch --skip-column-names "$@"
}
[[ $(db -e 'SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE()') == 0 ]]
"$admin" migrate
"$admin" doctor
# Same migration hashes, same table and column counts. No data is discarded.
db -e 'ALTER TABLE runtimes RENAME COLUMN owner_hash TO drift_probe'
trap 'db -e "ALTER TABLE runtimes RENAME COLUMN drift_probe TO owner_hash"' EXIT
if "$admin" doctor; then
    echo "doctor accepted a missing session ownership field" >&2
    exit 1
fi
db -e 'ALTER TABLE runtimes RENAME COLUMN drift_probe TO owner_hash'
trap - EXIT
"$admin" doctor
echo "PASS doctor refused column drift and accepted the repaired schema"
# Keep all result columns intact while changing the authorization predicate.
v13=database/mysql/migrations/0013_role_policy/up.sql
restore_grants() {
    sed -n '/^CREATE OR REPLACE ALGORITHM=MERGE/,$p' "$v13" | db
}
trap restore_grants EXIT
sed -n '/^CREATE OR REPLACE ALGORITHM=MERGE/,$p' "$v13" | sed 's/WHERE m.deleted=0/WHERE m.deleted=1/' | db
if "$admin" doctor; then
    echo 'doctor accepted a changed authorization predicate' >&2
    exit 1
fi
restore_grants
trap - EXIT
"$admin" doctor
echo "PASS doctor detected an altered policy view even with unchanged columns"
