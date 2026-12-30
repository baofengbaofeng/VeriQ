#!/usr/bin/env bash
# Drift probe only for a new throwaway MySQL schema. Use a private defaults file for the client.
set -euo pipefail
umask 077
: "${MYSQL_DEFAULTS:?}" "${VERIQ_DATABASE_URL:?}"
schema=${VERIQ_DATABASE_URL##*/}
[[ $schema =~ ^veriq_drift_[a-z0-9_]+_test$ && $VERIQ_DATABASE_URL == mysql://*@127.0.0.1:*/* ]] || exit 2
port=${VERIQ_DATABASE_URL##*@127.0.0.1:}
port=${port%%/*}
[[ $port =~ ^[0-9]{1,5}$ ]] || exit 2
admin="${CARGO_TARGET_DIR:-target}/debug/veriq-admin"
db() {
    mysql --defaults-extra-file="$MYSQL_DEFAULTS" --protocol=TCP --host=127.0.0.1 --port="$port" \
        --database="$schema" --batch --skip-column-names "$@"
}
# Bash 3.2 does not consistently honor errexit for standalone [[ ... ]] conditions.
assert_query() {
    local actual
    actual=$(db -e "$2")
    if [[ $actual != "$1" ]]; then
        echo "Unexpected SQL result at schema.sh line ${BASH_LINENO[0]}" >&2
        exit 1
    fi
}
assert_query 0 'SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE()'
unset VERIQ_SMTP VERIQ_OAUTH VERIQ_INTROSPECTION_SECRET VERIQ_SMTP_PASSWORD_TEST
VERIQ_ASSET_KEY=$(openssl rand -hex 32)
export VERIQ_ASSET_KEY
source tests/integration/distributed/mysql-versions.sh
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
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
assert_query 34 'SELECT MAX(version) FROM schema_versions'
db -e 'ALTER TABLE attempts DROP COLUMN isolation_level'
VERIQ_ORIGIN=invalid VERIQ_EDITOR_ENGINE=invalid VERIQ_MODE=cluster "$admin" migrate
if VERIQ_ORIGIN=invalid "$admin" doctor; then
    echo 'doctor skipped full service validation' >&2
    exit 1
fi
# Reconstruct old interrupted upgrades in this throwaway database only.
legacy_names() {
    # Reverse only the new columns in this disposable fixture before checking the frozen 0049 inventory.
    db -e "ALTER TABLE veriq_assistant_tasks DROP COLUMN eligibility_failures;
           ALTER TABLE veriq_account_security DROP CHECK recovery_mail_lease, DROP CHECK recovery_mail_state,
             DROP INDEX recovery_expired, DROP COLUMN mail_generation,
             DROP COLUMN mail_state, DROP COLUMN mail_deadline"
    # 0052 and 0053 created prefixed tables outside the atomic 0050 rename.
    # Restore the 0038 upload check before reconstructing the pre-prefix schema.
    db -e "DROP TABLE veriq_file_versions,veriq_step_file_chunks;
           DROP TABLE veriq_step_files;
           ALTER TABLE veriq_attachment_uploads DROP CHECK veriq_attachment_uploads_chk_1,
             ADD CONSTRAINT veriq_attachment_uploads_chk_1 CHECK (purpose IN ('DEFECT','ASSISTANT','REQUIREMENT'))"
    db -e 'DROP TABLE veriq_config_changes,veriq_config_receipts,veriq_config_consumers,
                      veriq_config_proposals,veriq_config_profiles,veriq_config_revisions;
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
assert_query 49 'SELECT MAX(version) FROM schema_versions'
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
# A hole with newer entries is corrupt. A write interrupted before recording 0051 leaves a contiguous prefix.
db -e 'DELETE FROM veriq_schema_versions WHERE version=51'
ledger='SELECT version,HEX(digest) FROM veriq_schema_versions ORDER BY version'
before=$(db -e "$ledger")
if "$admin" migrate; then
    echo 'accepted a non-contiguous migration ledger' >&2
    exit 1
fi
assert_query "$before" "$ledger"
# Recreate the interrupted 0051 layout, including the column removed by 0058.
db -e 'DROP TABLE veriq_config_changes,veriq_config_receipts,veriq_config_consumers,
                  veriq_config_proposals,veriq_config_profiles,veriq_config_revisions;
       DROP TABLE veriq_config_groups,veriq_config_clock; DELETE FROM veriq_schema_versions WHERE version>51'
db < "$fixture/51"
export VERIQ_SMTP='{"host":"config-probe.invalid","port":587,"from":"support@example.test",
    "transport":{"security":"starttls","auth":{"username":"fixture","passwordEnv":"VERIQ_SMTP_PASSWORD_TEST"}}}'
if "$admin" migrate; then
    echo 'accepted missing mail password' >&2
    exit 1
fi
assert_query 56 'SELECT MAX(version) FROM veriq_schema_versions'
assert_query 0 'SELECT COUNT(*) FROM veriq_config_profiles'
assert_query 0 'SELECT generation FROM veriq_config_clock WHERE singleton=1'
VERIQ_SMTP_PASSWORD_TEST=$(openssl rand -hex 24)
export VERIQ_SMTP_PASSWORD_TEST
"$admin" migrate
unset VERIQ_SMTP_PASSWORD_TEST
# Replaying an interrupted DDL receipt cannot re-read or reapply a deployment setting.
db -e 'DELETE FROM veriq_schema_versions WHERE version>=58'
VERIQ_SMTP=invalid "$admin" migrate
unset VERIQ_SMTP
assert_query 0 "SELECT COUNT(*) FROM veriq_config_groups WHERE group_key='EMPLOYEE_OAUTH'"
assert_query 1 "SELECT COUNT(*) FROM veriq_workspaces WHERE name='prefix probe'"
assert_query 0 "SELECT COUNT(*) FROM information_schema.tables
           WHERE table_schema=DATABASE() AND LEFT(table_name,6)<>'veriq_'"
assert_query 0 "SELECT COUNT(*) FROM information_schema.key_column_usage
           WHERE table_schema=DATABASE() AND LEFT(referenced_table_name,6)<>'veriq_'"
echo "PASS prefix migration resumed with the original workspace"
rm -rf -- "$fixture"
trap - EXIT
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
# Probe the key by its actual metadata. The name assigned by MySQL is not
# part of the contract, so also prove that a differently named key works.
key=$(db -e "SELECT index_name FROM information_schema.statistics
    WHERE table_schema=DATABASE() AND table_name='veriq_runs' AND non_unique=0
    GROUP BY index_name HAVING GROUP_CONCAT(column_name ORDER BY seq_in_index)='workspace_id,created_by,request_key'")
[[ $key =~ ^[[:alnum:]_]+$ ]] || exit 1
db -e "ALTER TABLE veriq_runs DROP INDEX \`$key\`"
for spec in 'INDEX ordinary(workspace_id,created_by,request_key)' \
    'UNIQUE INDEX reordered(workspace_id,request_key,created_by)' \
    'UNIQUE INDEX prefixed(workspace_id,created_by,request_key(8))' \
    'UNIQUE INDEX longer(workspace_id,created_by,request_key,id)'; do
    db -e "ALTER TABLE veriq_runs ADD $spec"
    if "$admin" doctor; then
        echo "doctor accepted incompatible request key: $spec" >&2
        exit 1
    fi
done
db -e 'ALTER TABLE veriq_runs DROP INDEX ordinary, DROP INDEX reordered, DROP INDEX prefixed, DROP INDEX longer'
if "$admin" doctor; then
    echo 'doctor accepted a missing request key' >&2
    exit 1
fi
db -e 'ALTER TABLE veriq_runs ADD UNIQUE INDEX restored(workspace_id,created_by,request_key)'
"$admin" doctor
echo 'PASS doctor refused missing and incompatible unique keys and accepted an equivalent renamed key'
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

assert_query 0 "SELECT COUNT(*) FROM information_schema.columns WHERE table_schema=DATABASE()
                AND table_name='veriq_config_groups' AND column_name='source_mode'"
assert_query 'OAUTH,SMTP' "SELECT GROUP_CONCAT(group_key ORDER BY group_key) FROM veriq_config_groups WHERE deleted=0"
assert_query 1 "SELECT COUNT(*) FROM veriq_config_groups WHERE group_key='OAUTH' AND setting='unconfigured'"
assert_query 1 'SELECT COUNT(*) FROM veriq_config_profiles'
assert_query 1 "SELECT COUNT(*) FROM veriq_config_profiles p JOIN veriq_config_groups g ON g.id=p.group_id
                WHERE g.group_key='SMTP' AND g.setting=p.public_id AND g.revision=1
                AND LOCATE('config-probe.invalid', p.sealed)=0"
assert_query 1 'SELECT generation FROM veriq_config_clock WHERE singleton=1'
assert_query 1 'SELECT COUNT(*) FROM veriq_config_revisions'
assert_query 1 "SELECT COUNT(*) FROM veriq_config_changes WHERE operation='initialize'"
if "$admin" config-import --group SMTP --label probe --apply; then
    echo 'obsolete administrative command accepted' >&2
    exit 1
fi
echo "PASS database settings initialized once with a protected credential and no deployment source"
node tests/integration/distributed/readiness.mjs
