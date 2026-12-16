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
for file in database/mysql/{migrations/0001_initial/up,assets,intelligence,identity,delivery,plans}.sql; do
    if [[ -s $root/v1 ]]; then printf '\n' >> "$root/v1"; fi
    cat "$file" >> "$root/v1"
done
v2=database/mysql/migrations/0002_device_access/up.sql
v3=database/mysql/migrations/0003_uploads/up.sql
v4=database/mysql/migrations/0004_source_receipts/up.sql
v5=database/mysql/migrations/0005_workspace_changes/up.sql
v6=database/mysql/migrations/0006_publication_reviews/up.sql
v7=database/mysql/migrations/0007_generated_cases/up.sql
v8=database/mysql/migrations/0008_workspace_keys/up.sql
v9=database/mysql/migrations/0009_client_audit/up.sql
v10=database/mysql/migrations/0010_notifications/up.sql
v11=database/mysql/migrations/0011_employees/up.sql
v12=database/mysql/migrations/0012_member_roles/up.sql
v13=database/mysql/migrations/0013_role_policy/up.sql
v14=database/mysql/migrations/0014_service_accounts/up.sql
v15=database/mysql/migrations/0015_device_credentials/up.sql
v16=database/mysql/migrations/0016_requirement_documents/up.sql
v17=database/mysql/migrations/0017_resource_drafts/up.sql
v18=database/mysql/migrations/0018_resource_versions/up.sql
v19=database/mysql/migrations/0019_execution_bindings/up.sql
v20=database/mysql/migrations/0020_fixture_bindings/up.sql
v21=database/mysql/migrations/0021_console_plans/up.sql
v22=database/mysql/migrations/0022_execution_tokens/up.sql
v23=database/mysql/migrations/0023_manual_sources/up.sql
v24=database/mysql/migrations/0024_defect_details/up.sql
v25=database/mysql/migrations/0025_editor_queries/up.sql
v26=database/mysql/migrations/0026_http_preview_samples/up.sql
v27=database/mysql/migrations/0027_database_observations/up.sql
v28=database/mysql/migrations/0028_dataset_reads/up.sql
v29=database/mysql/migrations/0029_workspace_providers/up.sql
v30=database/mysql/migrations/0030_assistant/up.sql
v31=database/mysql/migrations/0031_assistant_approvals/up.sql
v32=database/mysql/migrations/0032_offline_packages/up.sql
v33=database/mysql/migrations/0033_offline_uploads/up.sql
v34=database/mysql/migrations/0034_draft_trials/up.sql
v35=database/mysql/migrations/0035_worker_isolation/up.sql
v36=database/mysql/migrations/0036_assistant_files/up.sql
v37=database/mysql/migrations/0037_inbox_stream/up.sql
v38=database/mysql/migrations/0038_attachment_uploads/up.sql
v39=database/mysql/migrations/0039_offline_lifecycle/up.sql
v40=database/mysql/migrations/0040_claim_progress/up.sql
v41=database/mysql/migrations/0041_execution_evidence/up.sql
v42=database/mysql/migrations/0042_attempt_sources/up.sql
v43=database/mysql/migrations/0043_analysis/up.sql
v44=database/mysql/migrations/0044_workspace_archives/up.sql
v45=database/mysql/migrations/0045_session_devices/up.sql
v46=database/mysql/migrations/0046_device_login/up.sql
v47=database/mysql/migrations/0047_assistant_notifications/up.sql
source_db -e 'CREATE DATABASE veriq_dr_test COLLATE utf8mb4_0900_as_cs'
source_db veriq_dr_test < "$root/v1"
source_db veriq_dr_test < "$v2"
source_db veriq_dr_test < "$v3"
source_db veriq_dr_test < "$v4"
source_db veriq_dr_test < "$v5"
source_db veriq_dr_test < "$v6"
source_db veriq_dr_test < "$v7"
source_db veriq_dr_test < "$v8"
source_db veriq_dr_test < "$v9"
source_db veriq_dr_test < "$v10"
source_db veriq_dr_test < "$v11"
source_db veriq_dr_test < "$v12"
source_db veriq_dr_test < "$v13"
source_db veriq_dr_test < "$v14"
source_db veriq_dr_test < "$v15"
source_db veriq_dr_test < "$v16"
source_db veriq_dr_test < "$v17"
source_db veriq_dr_test < "$v18"
source_db veriq_dr_test < "$v19"
source_db veriq_dr_test < "$v20"
source_db veriq_dr_test < "$v21"
source_db veriq_dr_test < "$v22"
source_db veriq_dr_test < "$v23"
source_db veriq_dr_test < "$v24"
source_db veriq_dr_test < "$v25"
source_db veriq_dr_test < "$v26"
source_db veriq_dr_test < "$v27"
source_db veriq_dr_test < "$v28"
source_db veriq_dr_test < "$v29"
source_db veriq_dr_test < "$v30"
source_db veriq_dr_test < "$v31"
source_db veriq_dr_test < "$v32"
source_db veriq_dr_test < "$v33"
source_db veriq_dr_test < "$v34"
source_db veriq_dr_test < "$v35"
source_db veriq_dr_test < "$v36"
source_db veriq_dr_test < "$v37"
source_db veriq_dr_test < "$v38"
source_db veriq_dr_test < "$v39"
source_db veriq_dr_test < "$v40"
source_db veriq_dr_test < "$v41"
source_db veriq_dr_test < "$v42"
source_db veriq_dr_test < "$v43"
source_db veriq_dr_test < "$v44"
source_db veriq_dr_test < "$v45"
source_db veriq_dr_test < "$v46"
source_db veriq_dr_test < "$v47"
source_db veriq_dr_test <<SQL
INSERT INTO schema_versions(version,digest) VALUES
 (1,UNHEX('$(sha256sum < "$root/v1" | cut -d' ' -f1)')),
 (2,UNHEX('$(sha256sum < "$v2" | cut -d' ' -f1)')),
 (3,UNHEX('$(sha256sum < "$v3" | cut -d' ' -f1)')),
 (4,UNHEX('$(sha256sum < "$v4" | cut -d' ' -f1)')),
 (5,UNHEX('$(sha256sum < "$v5" | cut -d' ' -f1)')),
 (6,UNHEX('$(sha256sum < "$v6" | cut -d' ' -f1)')),
 (7,UNHEX('$(sha256sum < "$v7" | cut -d' ' -f1)')),
 (8,UNHEX('$(sha256sum < "$v8" | cut -d' ' -f1)')),
 (9,UNHEX('$(sha256sum < "$v9" | cut -d' ' -f1)')),
 (10,UNHEX('$(sha256sum < "$v10" | cut -d' ' -f1)')),
 (11,UNHEX('$(sha256sum < "$v11" | cut -d' ' -f1)')),
 (12,UNHEX('$(sha256sum < "$v12" | cut -d' ' -f1)')),
 (13,UNHEX('$(sha256sum < "$v13" | cut -d' ' -f1)')),
 (14,UNHEX('$(sha256sum < "$v14" | cut -d' ' -f1)')),
 (15,UNHEX('$(sha256sum < "$v15" | cut -d' ' -f1)')),
 (16,UNHEX('$(sha256sum < "$v16" | cut -d' ' -f1)')),
 (17,UNHEX('$(sha256sum < "$v17" | cut -d' ' -f1)')),
 (18,UNHEX('$(sha256sum < "$v18" | cut -d' ' -f1)')),
 (19,UNHEX('$(sha256sum < "$v19" | cut -d' ' -f1)')),
 (20,UNHEX('$(sha256sum < "$v20" | cut -d' ' -f1)')),
 (21,UNHEX('$(sha256sum < "$v21" | cut -d' ' -f1)')),
 (22,UNHEX('$(sha256sum < "$v22" | cut -d' ' -f1)')),
 (23,UNHEX('$(sha256sum < "$v23" | cut -d' ' -f1)')),
 (24,UNHEX('$(sha256sum < "$v24" | cut -d' ' -f1)')),
 (25,UNHEX('$(sha256sum < "$v25" | cut -d' ' -f1)')),
 (26,UNHEX('$(sha256sum < "$v26" | cut -d' ' -f1)')),
 (27,UNHEX('$(sha256sum < "$v27" | cut -d' ' -f1)')),
 (28,UNHEX('$(sha256sum < "$v28" | cut -d' ' -f1)')),
 (29,UNHEX('$(sha256sum < "$v29" | cut -d' ' -f1)')),
 (30,UNHEX('$(sha256sum < "$v30" | cut -d' ' -f1)')),
 (31,UNHEX('$(sha256sum < "$v31" | cut -d' ' -f1)')),
 (32,UNHEX('$(sha256sum < "$v32" | cut -d' ' -f1)')),
 (33,UNHEX('$(sha256sum < "$v33" | cut -d' ' -f1)')),
 (34,UNHEX('$(sha256sum < "$v34" | cut -d' ' -f1)')),
 (35,UNHEX('$(sha256sum < "$v35" | cut -d' ' -f1)')),
 (36,UNHEX('$(sha256sum < "$v36" | cut -d' ' -f1)')),
 (37,UNHEX('$(sha256sum < "$v37" | cut -d' ' -f1)')),
 (38,UNHEX('$(sha256sum < "$v38" | cut -d' ' -f1)')),
 (39,UNHEX('$(sha256sum < "$v39" | cut -d' ' -f1)')),
 (40,UNHEX('$(sha256sum < "$v40" | cut -d' ' -f1)')),
 (41,UNHEX('$(sha256sum < "$v41" | cut -d' ' -f1)')),
 (42,UNHEX('$(sha256sum < "$v42" | cut -d' ' -f1)')),
 (43,UNHEX('$(sha256sum < "$v43" | cut -d' ' -f1)')),
 (44,UNHEX('$(sha256sum < "$v44" | cut -d' ' -f1)')),
 (45,UNHEX('$(sha256sum < "$v45" | cut -d' ' -f1)')),
 (46,UNHEX('$(sha256sum < "$v46" | cut -d' ' -f1)')),
 (47,UNHEX('$(sha256sum < "$v47" | cut -d' ' -f1)'));
INSERT INTO workspaces(name,public_id) VALUES ('base',UUID());
SET @w=LAST_INSERT_ID(), @file=UUID(), @sha=SHA2('offline proof',256);
INSERT INTO runtimes(workspace_id,public_id,name,token_hash,engine)
    VALUES(@w,UUID(),'offline',UNHEX(SHA2(UUID(),256)),'fixture');
SET @d=LAST_INSERT_ID();
INSERT INTO offline_reports(workspace_id,public_id,runtime_id,package_key,attempt_key,manifest,proof,outcome,digest)
    VALUES(@w,UUID(),@d,UUID(),UUID(),JSON_OBJECT(),JSON_OBJECT(),'PASSED',UNHEX(@sha));
INSERT INTO offline_uploads(workspace_id,public_id,report_id,digest,size_bytes,confirmed_bytes,chunks,sealed,object_key,created_by,updated_by)
    VALUES(@w,@file,LAST_INSERT_ID(),UNHEX(@sha),13,13,JSON_ARRAY(@sha),1,CONCAT(@w,'/',@file,'/',@sha),@d,@d);
SQL
mkdir "$root/kit" "$root/store"
offline_key=$(source_db -N veriq_dr_test -e 'SELECT object_key FROM offline_uploads')
mkdir -p "$root/store/${offline_key%/*}"
printf 'offline proof' > "$root/store/$offline_key"
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$root/sign.pem"
openssl pkey -in "$root/sign.pem" -pubout -out "$root/verify.pem"
recovery=deploy/recovery/veriq-recovery
"$recovery" backup "$root/source.cnf" veriq_dr_test "$root/store" "$root/kit" "$root/sign.pem" "$root/full"
source_db veriq_dr_test <<'SQL'
UPDATE workspaces SET name='after backup' WHERE name='base';
FLUSH BINARY LOGS;
UPDATE workspaces SET name='after rotation' WHERE name='after backup';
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
    "$recovery" backup "$root/target.cnf" veriq_restore_check "$destination" "$root/kit" "$root/sign.pem" "$root/recaptured"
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
[[ $(target_db -N veriq_restore_check -e 'SELECT object_key FROM offline_uploads') = "$offline_key" ]]
[[ $(target_db -N veriq_restore_check -e 'SELECT name FROM workspaces') = 'after rotation' ]]
echo 'PASS signed recovery across log rotation and rejection of a mismatched checkpoint'
