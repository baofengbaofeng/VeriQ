#!/usr/bin/env bash
# After the browser journey, on a disposable local FILE schema or a matching versioned loopback S3 bucket.
set -euo pipefail
umask 077
schema=${VERIQ_DATABASE_URL##*/}
[[ $schema =~ ^veriq_(retention_[0-9]+|ci)_test$ && $VERIQ_DATABASE_URL == mysql://*@127.0.0.1:*/* ]]
[[ -f ${MYSQL_DEFAULTS:?} ]]
if [[ -n ${VERIQ_S3_BUCKET:-} ]]; then
    [[ $schema =~ ^veriq_retention_[0-9]+_test$ && $VERIQ_S3_BUCKET == "${schema//_/-}" ]]
    [[ ${AWS_ENDPOINT:?} =~ ^http://127\.0\.0\.1:[0-9]{1,5}$ ]]
    bucket(){ aws --endpoint-url "$AWS_ENDPOINT" s3api "$@" --bucket "$VERIQ_S3_BUCKET" --output text; }
    [[ $(bucket get-bucket-versioning --query Status) == Enabled ]]
    versions(){
        bucket list-object-versions --prefix "$1" --query '[length(Versions || `[]`),length(DeleteMarkers || `[]`)]'
    }
else
    [[ -d ${VERIQ_STORE:?} ]]
fi
port=${VERIQ_DATABASE_URL##*@127.0.0.1:}
port=${port%%/*}
[[ $port =~ ^[0-9]{1,5}$ ]]
admin="${CARGO_TARGET_DIR:-target}/debug/veriq-admin"
db(){
    mysql --defaults-extra-file="$MYSQL_DEFAULTS" --host=127.0.0.1 --port="$port" \
        --protocol=TCP --database="$schema" -N -B -e "$1"
}
select_attempt(){
    db "SELECT a.public_id,c.public_id FROM veriq_attempts a JOIN veriq_completion_receipts c ON c.attempt_id=a.id
        JOIN veriq_jobs j ON j.id=a.job_id WHERE a.evidence='ACKNOWLEDGED' AND a.phase='CLOSED' AND $1
        AND EXISTS(SELECT 1 FROM veriq_artifacts f WHERE f.attempt_id=a.id) ORDER BY a.id LIMIT 1"
}
read -r target receipt < <(select_attempt "j.debug=1 AND a.outcome='PASSED'")
read -r cited original < <(select_attempt 'EXISTS(SELECT 1 FROM veriq_defects d WHERE d.attempt_id=a.id)')
read -r retest newer < <(select_attempt 'EXISTS(SELECT 1 FROM veriq_retests r WHERE r.attempt_id=a.id)')
for id in "$target" "$receipt" "$cited" "$original" "$retest" "$newer"; do [[ $id =~ ^[a-f0-9-]{36}$ ]]; done
read -r workspace run closed elapsed < <(db "SELECT w.public_id,r.public_id,
    DATE_FORMAT(a.closed_at,'%Y-%m-%dT%H:%i:%s.%fZ'),TIMESTAMPDIFF(MICROSECOND,a.created_at,a.closed_at) DIV 1000
    FROM veriq_attempts a JOIN veriq_workspaces w ON w.id=a.workspace_id JOIN veriq_jobs j ON j.id=a.job_id
    JOIN veriq_runs r ON r.id=j.run_id WHERE a.public_id='$target'")
[[ $elapsed =~ ^[0-9]+$ ]]
check_report(){
    [[ $(db "SELECT DATE_FORMAT(closed_at,'%Y-%m-%dT%H:%i:%s.%fZ') \
FROM veriq_attempts WHERE public_id='$target'") = "$closed" ]]
    if [[ -n ${VERIQ_B:-} ]]; then
        node tests/integration/distributed/retention.mjs "$target" "$receipt" "${keys##*/}" "$1" \
            "$workspace" "$run" "$closed" "$elapsed"
    fi
}
state(){ db "SELECT evidence FROM veriq_attempts WHERE public_id='$target'"; }
retire(){ "$admin" retire-evidence --attempt "$1" --receipt "$2" --days 30 "${@:3}"; }
deny(){ if retire "$@" >/dev/null 2>&1; then echo 'Unsafe retirement accepted' >&2; exit 1; fi; }
deny "$target" "$receipt" --apply
db "UPDATE veriq_completion_receipts SET created_at=UTC_TIMESTAMP(6)-INTERVAL 31 DAY \
WHERE public_id IN ('$receipt','$original','$newer')"
deny "$target" "$original" --apply
deny "$cited" "$original" --apply
deny "$retest" "$newer" --apply
retire "$target" "$receipt" | grep -q ELIGIBLE
[[ $(state) = ACKNOWLEDGED ]]
keys=$(db "SELECT f.object_key FROM veriq_artifacts f JOIN veriq_attempts a ON a.id=f.attempt_id \
WHERE a.public_id='$target' AND f.deleted=0")
[[ -n $keys ]]
for key in $keys; do
    [[ $key =~ ^[0-9]+/$target/[a-f0-9]{64}$ ]]
    if [[ -n ${VERIQ_S3_BUCKET:-} ]]; then
        [[ $(versions "$key") == $'1\t0' ]]
    else
        [[ -s $VERIQ_STORE/$key ]]
    fi
done
check_report ACKNOWLEDGED
# Crash-equivalent failure between deleting bytes and committing the result.
db "DELIMITER //
CREATE TRIGGER interrupt_retirement BEFORE UPDATE ON veriq_attempts FOR EACH ROW BEGIN
 IF NEW.public_id='$target' AND NEW.evidence='RETIRED' THEN SIGNAL SQLSTATE '45000'; END IF; END//
DELIMITER ;"
trap 'db "DROP TRIGGER IF EXISTS interrupt_retirement"' EXIT
deny "$target" "$receipt" --apply
[[ $(state) = RETIRING ]]
check_report RETIRING
db 'DROP TRIGGER interrupt_retirement'
trap - EXIT
removed(){
    for key in $keys; do
        if [[ -n ${VERIQ_S3_BUCKET:-} ]]; then
            # Keep historical versions under bucket lifecycle control. A retry
            # must neither erase them nor stack more delete markers.
            [[ $(versions "$key") == $'1\t1' ]]
            [[ $(bucket list-objects-v2 --prefix "$key" --no-paginate --query KeyCount) == 0 ]]
        else
            [[ ! -e $VERIQ_STORE/$key ]]
        fi
    done
}
removed
retire "$target" "$receipt" --apply | grep -q RETIRED
check_report RETIRED
retire "$target" "$receipt" --apply | grep -q RETIRED
[[ $(state) = RETIRED ]]
check_report RETIRED
removed
[[ $(db "SELECT COUNT(*) FROM veriq_audit_events WHERE target='$target' \
AND operation IN ('evidence.retiring','evidence.retired')") = 2 ]]
[[ $(db "SELECT COUNT(*) FROM veriq_attempts WHERE public_id IN ('$cited','$retest') \
AND evidence='ACKNOWLEDGED'") = 2 ]]
[[ $(db "SELECT COUNT(*) FROM veriq_artifacts f JOIN veriq_attempts a ON a.id=f.attempt_id \
WHERE a.public_id='$target' AND f.deleted=0") = 0 ]]
echo 'PASS aged evidence retirement, reference protection and idempotent recovery after object removal'
