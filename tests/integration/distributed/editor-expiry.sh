#!/usr/bin/env bash
# Run only on the private schema created by the two-node integration harness.
set -euo pipefail
schema=${VERIQ_DATABASE_URL##*/}
[[ $schema =~ ^veriq_(retention_[0-9]+|ci|review_[0-9]+)_test$ && $VERIQ_DATABASE_URL == mysql://*@127.0.0.1:*/* ]]
port=${VERIQ_DATABASE_URL##*@127.0.0.1:}
port=${port%%/*}
[[ $port =~ ^[0-9]{1,5}$ && -f ${MYSQL_DEFAULTS:?} ]]
db() {
    mysql --defaults-extra-file="$MYSQL_DEFAULTS" --host=127.0.0.1 --port="$port" \
        --protocol=TCP --database="$schema" -N -B -e "$1"
}
# Use the retained, private message table from tables.mjs. Advance only its
# deadline so the normal worker sweeper must remove its blocks too.
target=$(db "SELECT id FROM veriq_editor_queries WHERE kind='MESSAGE_TABLE' ORDER BY id DESC LIMIT 1")
[[ $target =~ ^[0-9]+$ ]]
[[ $(db "SELECT COUNT(*) FROM veriq_editor_query_parts WHERE query_id=$target") = 1 ]]
db "UPDATE veriq_editor_queries SET expires_at=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND WHERE id=$target"
for _ in {1..50}; do
    [[ $(db "SELECT COUNT(*) FROM veriq_editor_queries WHERE id=$target") = 0 ]] && break
    sleep 1
done
[[ $(db "SELECT COUNT(*) FROM veriq_editor_queries WHERE id=$target") = 0 ]]
[[ $(db "SELECT COUNT(*) FROM veriq_editor_query_parts WHERE query_id=$target") = 0 ]]
echo 'PASS private editor expiry removed the context and all its blocks'
