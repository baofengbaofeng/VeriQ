#!/usr/bin/env bash
# Linux, MySQL 8.4 distribution (including mysqld, clients and mysqlbinlog).
# Run as a regular user. The default FILE test uses no external resources.
# Optional S3 variation requires a disposable loopback versioned bucket,
# VERIQ_TEST_RECOVERY_BUCKET, AWS credentials and the s3-enabled server.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../../.."
: "${MYSQL_BASEDIR:?Provide a local MySQL 8.4 installation}"
[[ $EUID -ne 0 ]] || { echo "Run as a regular user" >&2; exit 1; }
export PATH="$MYSQL_BASEDIR/bin:$MYSQL_BASEDIR/sbin:$PATH"
root=$(mktemp -d)
finish() {
    for node in source target; do
        if [[ -S $root/$node.sock ]]; then
            mysql --defaults-file="$root/$node.cnf" -e SHUTDOWN || return 1
        fi
    done
    for i in {1..100}; do
        if [[ ! -e $root/source.pid && ! -e $root/target.pid ]]; then
            rm -rf -- "$root"
            return
        fi
        sleep 0.1
    done
    echo "Check for lingering test servers in $root" >&2
    return 1
}
trap finish EXIT
for node in source target; do
    args=(--no-defaults --basedir="$MYSQL_BASEDIR" --datadir="$root/$node" --socket="$root/$node.sock"
          --pid-file="$root/$node.pid" --skip-networking --mysqlx=0 --secure-file-priv=NULL
          --collation-server=utf8mb4_0900_as_cs --innodb-buffer-pool-size=32M --log-error="$root/$node.log")
    printf '[client]\nuser=root\nprotocol=socket\nsocket=%s\n' "$root/$node.sock" > "$root/$node.cnf"
    mysqld "${args[@]}" --initialize-insecure
    mysqld "${args[@]}" --daemonize
done
source_db() { mysql --defaults-file="$root/source.cnf" "$@"; }
target_db() { mysql --defaults-file="$root/target.cnf" "$@"; }
source tests/integration/distributed/mysql-versions.sh
assemble_versions "$root/sql"
source_db -e 'CREATE DATABASE veriq_dr_test COLLATE utf8mb4_0900_as_cs'
while IFS=$'\t' read -r version _; do
    source_db veriq_dr_test < "$root/sql/$version"
    source_db veriq_dr_test < "$root/sql/$version.register"
done < database/mysql/versions.tsv
source_db veriq_dr_test <<SQL
INSERT INTO veriq_workspaces(name,public_id) VALUES ('base',UUID());
SET @w=LAST_INSERT_ID(), @file=UUID(), @sha=SHA2('offline proof',256);
INSERT INTO veriq_runtimes(workspace_id,public_id,name,token_hash,engine)
    VALUES(@w,UUID(),'offline',UNHEX(SHA2(UUID(),256)),'fixture');
SET @d=LAST_INSERT_ID();
INSERT INTO veriq_offline_reports(workspace_id,public_id,runtime_id,package_key,\
attempt_key,manifest,proof,outcome,digest)
    VALUES(@w,UUID(),@d,UUID(),UUID(),JSON_OBJECT(),JSON_OBJECT(),'PASSED',UNHEX(@sha));
INSERT INTO veriq_offline_uploads(workspace_id,public_id,report_id,digest,size_bytes,\
confirmed_bytes,chunks,sealed,object_key,created_by,updated_by)
    VALUES(@w,@file,LAST_INSERT_ID(),UNHEX(@sha),13,13,JSON_ARRAY(@sha),1,CONCAT(@w,'/',@file,'/',@sha),@d,@d);
SQL
mkdir "$root/kit" "$root/store"
offline_key=$(source_db -N veriq_dr_test -e 'SELECT object_key FROM veriq_offline_uploads')
mkdir -p "$root/store/${offline_key%/*}"
printf 'offline proof' > "$root/store/$offline_key"
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$root/sign.pem"
openssl pkey -in "$root/sign.pem" -pubout -out "$root/verify.pem"
recovery=deploy/recovery/veriq-recovery
"$recovery" backup "$root/source.cnf" veriq_dr_test "$root/store" "$root/kit" "$root/sign.pem" "$root/full"
source_db veriq_dr_test <<'SQL'
UPDATE veriq_workspaces SET name='after backup' WHERE name='base';
FLUSH BINARY LOGS;
UPDATE veriq_workspaces SET name='after rotation' WHERE name='after backup';
SQL
"$recovery" checkpoint "$root/source.cnf" veriq_dr_test "$root/store" "$root/sign.pem" "$root/point"
destination="$root/recovered"
if [[ -n ${VERIQ_TEST_RECOVERY_BUCKET:-} ]]; then
    [[ $AWS_ENDPOINT =~ ^http://127\.0\.0\.1:[0-9]+/?$ ]]
    destination="s3://$VERIQ_TEST_RECOVERY_BUCKET"
fi
replay() {
    "$recovery" replay "$root/target.cnf" veriq_restore_check "$root/verify.pem" "$root/full" "$1" "$destination"
}
if replay "$root/full"; then exit 1; fi
[[ $(target_db -N -e "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name='veriq_restore_check'") = 0 ]]
replay "$root/point"
if [[ $destination = s3://* ]]; then
    "$recovery" backup "$root/target.cnf" veriq_restore_check "$destination" \
        "$root/kit" "$root/sign.pem" "$root/recaptured"
    "$recovery" verify "$root/verify.pem" "$root/recaptured"
    cmp "$root/store/$offline_key" "$root/recaptured/objects/$offline_key"
    grep -Fq "$offline_key" "$root/recaptured/versions.tsv"
    # A concurrent create after the empty-bucket preflight must not overwrite existing bytes.
    if VERIQ_S3_BUCKET=$VERIQ_TEST_RECOVERY_BUCKET "${VERIQ_RECOVERY_SERVER:-veriq-server}" \
        recovery-objects restore "$root/point" > "$root/duplicate" 2>&1; then exit 1; fi
    original=$(cut -f2 "$root/recaptured/versions.tsv")
    [[ -n $original && $(aws --endpoint-url "$AWS_ENDPOINT" s3api head-object --bucket "$VERIQ_TEST_RECOVERY_BUCKET" \
        --key "$offline_key" --query VersionId --output text) = "$original" ]]
    echo 'PASS versioned S3 restore, pooled recapture and create-only conflict'
else
    cmp "$root/store/$offline_key" "$root/recovered/$offline_key"
fi
[[ $(target_db -N veriq_restore_check -e 'SELECT object_key FROM veriq_offline_uploads') = "$offline_key" ]]
[[ $(target_db -N veriq_restore_check -e 'SELECT name FROM veriq_workspaces') = 'after rotation' ]]
echo 'PASS signed recovery across log rotation and rejection of a mismatched checkpoint'
