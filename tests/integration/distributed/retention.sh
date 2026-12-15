#!/usr/bin/env bash
# After the browser journey, on a disposable local FILE test schema only.
set -euo pipefail
umask 077
schema=${VERIQ_DATABASE_URL##*/}
[[ $schema =~ ^veriq_(retention_[0-9]+|ci)_test$ && $VERIQ_DATABASE_URL == mysql://*@127.0.0.1:*/* ]]
[[ -z ${VERIQ_S3_BUCKET:-} && -d ${VERIQ_STORE:?} && -f ${MYSQL_DEFAULTS:?} ]]
port=${VERIQ_DATABASE_URL##*@127.0.0.1:}
port=${port%%/*}
[[ $port =~ ^[0-9]{1,5}$ ]]
admin="${CARGO_TARGET_DIR:-target}/debug/veriq-admin"
db(){
    mysql --defaults-extra-file="$MYSQL_DEFAULTS" --host=127.0.0.1 --port="$port" --protocol=TCP --database="$schema" -N -B -e "$1"
}
select_attempt(){
    db "SELECT a.public_id,c.public_id FROM attempts a JOIN completion_receipts c ON c.attempt_id=a.id
        JOIN jobs j ON j.id=a.job_id WHERE a.evidence='ACKNOWLEDGED' AND a.phase='CLOSED' AND $1
        AND EXISTS(SELECT 1 FROM artifacts f WHERE f.attempt_id=a.id) ORDER BY a.id LIMIT 1"
}
read -r target receipt < <(select_attempt "j.debug=1 AND a.outcome='PASSED'")
read -r cited original < <(select_attempt 'EXISTS(SELECT 1 FROM defects d WHERE d.attempt_id=a.id)')
read -r retest newer < <(select_attempt 'EXISTS(SELECT 1 FROM retests r WHERE r.attempt_id=a.id)')
for id in "$target" "$receipt" "$cited" "$original" "$retest" "$newer"; do [[ $id =~ ^[a-f0-9-]{36}$ ]]; done
check_report(){
    if [[ -n ${VERIQ_B:-} ]]; then
        node tests/integration/distributed/retention.mjs "$target" "$receipt" "${keys##*/}" "$1"
    fi
}
state(){ db "SELECT evidence FROM attempts WHERE public_id='$target'"; }
retire(){ "$admin" retire-evidence --attempt "$1" --receipt "$2" --days 30 "${@:3}"; }
deny(){ if retire "$@" >/dev/null 2>&1; then echo 'Unsafe retirement accepted' >&2; exit 1; fi; }
deny "$target" "$receipt" --apply
db "UPDATE completion_receipts SET created_at=UTC_TIMESTAMP(6)-INTERVAL 31 DAY WHERE public_id IN ('$receipt','$original','$newer')"
deny "$target" "$original" --apply
deny "$cited" "$original" --apply
deny "$retest" "$newer" --apply
retire "$target" "$receipt" | grep -q ELIGIBLE
[[ $(state) = ACKNOWLEDGED ]]
keys=$(db "SELECT f.object_key FROM artifacts f JOIN attempts a ON a.id=f.attempt_id WHERE a.public_id='$target' AND f.deleted=0")
[[ -n $keys ]]
for key in $keys; do [[ $key =~ ^[0-9]+/$target/[a-f0-9]{64}$ && -s $VERIQ_STORE/$key ]]; done
# Crash-equivalent failure between deleting bytes and committing the result.
db "DELIMITER //
CREATE TRIGGER interrupt_retirement BEFORE UPDATE ON attempts FOR EACH ROW BEGIN
 IF NEW.public_id='$target' AND NEW.evidence='RETIRED' THEN SIGNAL SQLSTATE '45000'; END IF; END//
DELIMITER ;"
trap 'db "DROP TRIGGER IF EXISTS interrupt_retirement"' EXIT
deny "$target" "$receipt" --apply
[[ $(state) = RETIRING ]]
check_report RETIRING
db 'DROP TRIGGER interrupt_retirement'
trap - EXIT
for key in $keys; do [[ ! -e $VERIQ_STORE/$key ]]; done
retire "$target" "$receipt" --apply | grep -q RETIRED
retire "$target" "$receipt" --apply | grep -q RETIRED
[[ $(state) = RETIRED ]]
check_report RETIRED
[[ $(db "SELECT COUNT(*) FROM audit_events WHERE target='$target' AND operation IN ('evidence.retiring','evidence.retired')") = 2 ]]
[[ $(db "SELECT COUNT(*) FROM attempts WHERE public_id IN ('$cited','$retest') AND evidence='ACKNOWLEDGED'") = 2 ]]
[[ $(db "SELECT COUNT(*) FROM artifacts f JOIN attempts a ON a.id=f.attempt_id WHERE a.public_id='$target' AND f.deleted=0") = 0 ]]
echo 'PASS aged evidence retirement, reference protection and idempotent recovery after object removal'
