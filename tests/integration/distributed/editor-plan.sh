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
# Exercise the two-entry editor plan independently of the single-entry retry plan.
plan=$(db "SELECT DISTINCT p.public_id FROM veriq_execution_plans p
    JOIN veriq_plan_runs pr ON p.id=pr.plan_id JOIN veriq_jobs j ON j.run_id=pr.run_id
    JOIN veriq_execution_bindings b ON b.job_id=j.id JOIN veriq_asset_versions a ON a.id=b.adapter_version
    WHERE a.deleted=1 AND JSON_LENGTH(p.matrix)=2 AND p.enabled=1 AND p.next_at IS NOT NULL")
[[ $plan =~ ^[a-f0-9-]{36}$ ]]
runs=$(db 'SELECT COUNT(*) FROM veriq_runs')
db "UPDATE veriq_execution_plans SET next_at=UTC_TIMESTAMP(6)-INTERVAL 10 SECOND WHERE public_id='$plan'"
for _ in {1..60}; do
    [[ $(db "SELECT enabled FROM veriq_execution_plans WHERE public_id='$plan'") = 0 ]] && break
    sleep 1
done
[[ $(db "SELECT COUNT(*) FROM veriq_execution_plans WHERE public_id='$plan' AND enabled=0 AND revision=2") = 1 ]]
[[ $(db "SELECT COUNT(*) FROM veriq_audit_events WHERE target='$plan' AND operation='plan.suspended'") = 1 ]]
[[ $(db 'SELECT COUNT(*) FROM veriq_runs') = "$runs" ]]
echo 'PASS trigger with revoked adapter suspended atomically without a partial run'
