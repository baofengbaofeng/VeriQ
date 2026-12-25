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
source tests/integration/distributed/mysql-versions.sh
fixture=$(mktemp -d)
assemble_versions "$fixture"
for version in {1..34}; do
    db < "$fixture/$version"
    db < "$fixture/$version.register"
done
# Only the first ALTER finished before interruption. Reject a same-named, incompatible column.
sed -n '1,/;$/p' "$fixture/35" | db
db -e 'ALTER TABLE attempts ADD COLUMN isolation_level INT'
if "$admin" migrate; then
    echo 'accepted incompatible isolation_level' >&2
    exit 1
fi
[[ $(db -e 'SELECT MAX(version) FROM schema_versions') == 34 ]]
db -e 'ALTER TABLE attempts DROP COLUMN isolation_level'
VERIQ_ORIGIN=invalid VERIQ_EDITOR_ENGINE=invalid VERIQ_MODE=cluster "$admin" migrate
if VERIQ_ORIGIN=invalid "$admin" doctor; then
    echo 'doctor skipped full service validation' >&2
    exit 1
fi
# Reconstruct old interrupted upgrades in this throwaway database only.
legacy_names() {
    db -e 'DROP TABLE veriq_config_changes,veriq_config_receipts,veriq_config_consumers,veriq_config_proposals,veriq_config_profiles,veriq_config_revisions;
           DROP TABLE veriq_config_groups,veriq_config_clock; DELETE FROM veriq_schema_versions WHERE version>=50'
    { echo 'RENAME TABLE'; sed -nE 's/^    ([a-z_]+) TO (veriq_[a-z_]+)([,;])$/    \2 TO \1\3/p' "$fixture/50"; } | db
    sed -n '/^CREATE OR REPLACE ALGORITHM=MERGE/,$p' "$fixture/44" | db
}
legacy_names
db -e 'DELETE FROM schema_versions WHERE version>=47; ALTER TABLE attempts DROP COLUMN closed_at'
"$admin" migrate
legacy_names
db -e 'DELETE FROM schema_versions WHERE version>=48'
"$admin" migrate
legacy_names
db -e 'DELETE FROM schema_versions WHERE version=49'
"$admin" migrate
legacy_names
db -e "INSERT INTO workspaces(public_id,name) VALUES(UUID(),'prefix probe'); CREATE TABLE veriq_workspaces(id INT)"
if "$admin" migrate; then
    echo 'accepted conflicting table names' >&2
    exit 1
fi
[[ $(db -e 'SELECT MAX(version) FROM schema_versions') == 49 ]]
db -e 'DROP TABLE veriq_workspaces'
# Simulate interruption between the atomic rename and view refresh, then just before recording 0050.
sed -n '1,/;$/p' "$fixture/50" | db
if "$admin" doctor; then
    echo 'accepted incomplete rename' >&2
    exit 1
fi
"$admin" migrate
legacy_names
db < "$fixture/50"
"$admin" migrate
db -e 'DELETE FROM veriq_schema_versions WHERE version=51'
"$admin" migrate
"$admin" migrate
[[ $(db -e "SELECT COUNT(*) FROM veriq_workspaces WHERE name='prefix probe'") == 1 ]]
[[ $(db -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND LEFT(table_name,6)<>'veriq_'") == 0 ]]
[[ $(db -e "SELECT COUNT(*) FROM information_schema.key_column_usage WHERE table_schema=DATABASE() AND LEFT(referenced_table_name,6)<>'veriq_'") == 0 ]]
echo "PASS prefix migration resumed with the original workspace"
rm -rf -- "$fixture"
"$admin" doctor
# Same migration hashes, same table and column counts. No data is discarded.
db -e 'ALTER TABLE veriq_runtimes RENAME COLUMN owner_hash TO drift_probe'
trap 'db -e "ALTER TABLE veriq_runtimes RENAME COLUMN drift_probe TO owner_hash"' EXIT
if "$admin" doctor; then
    echo "doctor accepted a missing session ownership field" >&2
    exit 1
fi
db -e 'ALTER TABLE veriq_runtimes RENAME COLUMN drift_probe TO owner_hash'
trap - EXIT
"$admin" doctor
echo "PASS doctor refused column drift and accepted the repaired schema"
# Keep all result columns intact while changing the authorization predicate.
v50=database/mysql/migrations/0050_table_prefix/up.sql
restore_grants() {
    sed -n '/^CREATE OR REPLACE ALGORITHM=MERGE/,$p' "$v50" | db
}
trap restore_grants EXIT
sed -n '/^CREATE OR REPLACE ALGORITHM=MERGE/,$p' "$v50" | sed 's/WHERE m.deleted=0/WHERE m.deleted=1/' | db
if "$admin" doctor; then
    echo 'doctor accepted a changed authorization predicate' >&2
    exit 1
fi
restore_grants
trap - EXIT
"$admin" doctor
echo "PASS doctor detected an altered policy view even with unchanged columns"

# A dry run must not create or publish a profile. Repeating an import must retain one sealed payload.
(
    VERIQ_ASSET_KEY=$(openssl rand -hex 32)
    export VERIQ_ASSET_KEY
    export VERIQ_SMTP='{"host":"config-probe.invalid","port":587,"from":"support@example.test","transport":{"security":"starttls"}}'
    import_profile() {
        "$admin" config-import --group SMTP --label probe "$@"
    }
    [[ $(db -e "SELECT COUNT(*) FROM veriq_config_groups WHERE deleted=0 AND revision=0 AND source_mode='deployment'") == 2 ]]
    if VERIQ_SMTP='{}' import_profile --apply; then
        echo 'accepted an invalid target'
        exit 1
    fi
    preview=$(import_profile)
    [[ $preview != *config-probe.invalid* && $(db -e 'SELECT COUNT(*) FROM veriq_config_profiles') == 0 ]]
    first=$(import_profile --apply)
    second=$(import_profile --apply)
    [[ $first == "$second" && $first != *config-probe.invalid* ]]
    [[ $(db -e "SELECT COUNT(*) FROM veriq_config_profiles WHERE LOCATE('config-probe.invalid', sealed)=0") == 1 ]]
    [[ $(db -e 'SELECT COUNT(*) FROM veriq_config_profiles') == 1 ]]
    [[ $(db -e 'SELECT generation FROM veriq_config_clock WHERE singleton=1') == 0 ]]
    [[ $(db -e 'SELECT COUNT(*) FROM veriq_config_revisions') == 0 ]]
)
echo "PASS runtime configuration import is validated, private, idempotent and inactive"
